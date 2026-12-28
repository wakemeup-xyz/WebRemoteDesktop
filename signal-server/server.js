require('dotenv').config();

const express = require('express');
const http = require('http');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const path = require('path');
const proxyaddr = require('proxy-addr');
const { Server } = require('socket.io');
const { createAuthRouter } = require('./routes/auth');
const {
  loadConfig,
  getTurnStatus,
} = require('./lib/config');
const {
  buildViewerBootstrapSnapshot,
  projectLegacyWebrtcConfig,
} = require('./lib/viewer-bootstrap');
const {
  loadWebAssetManifest,
  createWebAssetMiddleware,
} = require('./lib/web-assets');
const { buildWebClient, stopBuildService } = require('./scripts/build-web-client');
const { readBearerToken, verifyAccessToken } = require('./lib/auth');
const {
  setupSignaling,
  connections,
  getConnectionStatus,
  issueProofAdmission,
  getHostCapabilities,
  createRuntimeContext,
  runtimeContext: defaultSignalingRuntime,
} = require('./websocket/signaling');
const {
  loadRecentDiagnostics,
  dedupeDiagnosticsByAttempt,
  buildConnectionSummary,
  getDiagDir,
  ingestDiagnosticPayload,
} = require('./lib/diagnostic');
const { createDiagnosticStore } = require('./lib/diagnostic-store');
const { setupTerminal } = require('./websocket/terminal');
const { ensureNodePtySpawnHelperExecutable } = require('./lib/terminal/node-pty-setup');
const { createRotatingFileSink, createStructuredLogger } = require('./lib/observability/logger');
const { createRecentEventStore } = require('./lib/observability/store');
const { createRuntimeObserver, bindRuntimeObserver } = require('./lib/observability/runtime');
const { createEntryObserver, bindEntryObserver } = require('./lib/observability/entry');
const { createViewerHeartbeatRegistry } = require('./lib/observability/viewer-heartbeat');
const { createRuntimeEvidenceRecorder } = require('./lib/observability/runtime-evidence');
const { createTerminalAudit } = require('./lib/terminal/audit');
const { TerminalMetrics } = require('./lib/terminal/metrics');
const rateLimit = require('express-rate-limit');
const { createHash } = require('node:crypto');
const { createTurnSelfTestRunner } = require('./lib/turn-selftest');

const trustLoopbackProxy = proxyaddr.compile('loopback');

function requireAccessToken(req, res, next) {
  return requireAccessTokenForConfig(null)(req, res, next);
}

function requireAccessTokenForConfig(config) {
  return (req, res, next) => {
  try {
    const token = readBearerToken(req.headers.authorization);
    if (!token) {
      return res.status(401).json({ error: 'Missing bearer token' });
    }
    req.user = verifyAccessToken(token, config);
    return next();
  } catch (_err) {
    return res.status(401).json({ error: 'Invalid token' });
  }
  };
}

function createServerApp(options = {}) {
  const config = options.config || loadConfig();
  const requireConfiguredAccessToken = requireAccessTokenForConfig(config);
  // Keep the historical process-wide context for the default server. Tests and
  // embedders may inject an isolated context explicitly.
  const signalingRuntime = options.signalingRuntimeContext || defaultSignalingRuntime;
  const logger = options.logger || console;
  logger.info?.('[DIAGNOSTIC] persistence=%s source=%s path=%s',
    config.enableDiagPersist ? 'enabled' : 'disabled',
    process.env.WRD_ENABLE_DIAG_PERSIST != null ? 'environment' : 'config',
    getDiagDir());
  const recentEventStore = options.recentEventStore || createRecentEventStore();
  const structuredFileSink = createRotatingFileSink({
    filePath: config.logDir ? path.join(config.logDir, 'signal-server.jsonl') : '',
    maxBytes: config.logMaxBytes,
    backupCount: config.logBackupCount,
  });
  const structuredLogger = options.structuredLogger || createStructuredLogger({
    write(line) {
      structuredFileSink.write(line + '\n');
      try {
        logger.info?.(JSON.parse(line));
      } catch (_error) {
        logger.info?.(line);
      }
    },
  });
  const terminalAudit = options.terminalAudit || createTerminalAudit({
    logger,
    structuredLogger,
    recentEventStore,
    auditLogPath: config.terminalAuditLog,
    maxBytes: config.logMaxBytes,
    backupCount: config.logBackupCount,
  });
  const terminalOptions = options.terminal || {};
  if (
    options.terminalMetrics
    && terminalOptions.metrics
    && options.terminalMetrics !== terminalOptions.metrics
  ) {
    throw new Error('[terminal] Explicit metrics instances must match');
  }
  const explicitTerminalMetrics = options.terminalMetrics || terminalOptions.metrics || null;
  const managerMetrics = terminalOptions.sessionManager?.metrics || null;
  if (explicitTerminalMetrics && managerMetrics && explicitTerminalMetrics !== managerMetrics) {
    throw new Error('[terminal] Explicit metrics instance must match sessionManager.metrics');
  }
  const terminalMetrics = explicitTerminalMetrics || managerMetrics || new TerminalMetrics();
  ensureNodePtySpawnHelperExecutable(logger);

  const app = express();
  const server = http.createServer(app);
  const runtimeObserver = options.runtimeObserver || createRuntimeObserver({
    // Node normalizes maxRSS to KiB on every supported platform.
    samplePeakRss: () => process.resourceUsage().maxRSS / 1024,
  });
  const runtimeEvidence = options.runtimeEvidence || createRuntimeEvidenceRecorder();
  const viewerHeartbeat = createViewerHeartbeatRegistry({ logger, runtimeSnapshot: () => runtimeObserver.snapshot(),
    onSnapshot: data => runtimeEvidence.observeHeartbeat(data) });
  server.on('close', () => viewerHeartbeat.stop());
  server.on('error', () => viewerHeartbeat.stop());
  bindRuntimeObserver(server, runtimeObserver);

  const entryObserver = options.entryObserver || createEntryObserver({ structuredLogger, recentEventStore });

  app.set('trust proxy', trustLoopbackProxy);
  app.use((req, res, next) => {
    try { entryObserver.observeHttp(req, res); } catch { /* Best-effort entry evidence. */ }
    return next();
  });
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(compression({
    // Compress HTML/JS/CSS; skip already-tiny or precompressed payloads.
    threshold: 1024,
  }));
  app.use(cors({
    origin(origin, callback) {
      if (!origin || config.corsOrigins.length === 0 || config.corsOrigins.includes('*') || config.corsOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('CORS origin denied'));
    },
    credentials: false,
  }));
  app.use(express.json({ limit: '200kb' }));
  app.use('/api/auth', createAuthRouter({
    config,
    configMode: 'exact',
    runtimeContext: signalingRuntime,
    logger,
    terminalAudit,
    terminalMetrics,
  }));

  const webClientPath = path.join(__dirname, '..', 'web-client');
  const webClientDistPath = options.webClientDistPath
    || path.join(webClientPath, 'dist');
  const allowSourceFallback = options.allowSourceFallback === true
    || String((options.config && options.config.nodeEnv) || process.env.NODE_ENV || '') === 'test';
  let webAssetManifest = options.webAssetManifest || null;
  if (!webAssetManifest) {
    try {
      webAssetManifest = loadWebAssetManifest({ distDir: webClientDistPath });
    } catch (error) {
      if (!allowSourceFallback) {
        throw new Error(
          `[web-assets] production requires a valid dist manifest at ${webClientDistPath}: ${error.message}`,
        );
      }
      webAssetManifest = null;
    }
  }
  if (webAssetManifest) {
    app.use(createWebAssetMiddleware({
      express,
      distDir: webClientDistPath,
      manifest: webAssetManifest,
    }));
    logger.log?.('Serving generated web assets from:', webClientDistPath);
  } else if (allowSourceFallback) {
    app.use(express.static(webClientPath, {
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      },
    }));
    logger.log?.('Serving static files from source fallback:', webClientPath);
  } else {
    throw new Error('[web-assets] missing web asset manifest; refusing source/CDN fallback');
  }

  const io = new Server(server, {
    cors: {
      origin: config.corsOrigins.length ? config.corsOrigins : true,
      methods: ['GET', 'POST'],
      credentials: false
    },
    maxHttpBufferSize: 2e6,
    perMessageDeflate: false,
    httpCompression: false,
  });

  bindEntryObserver(server, io.engine, entryObserver);
  setupSignaling(io, { config, logger, recentEventStore, structuredLogger,
    observeDiagnostic: report => runtimeEvidence.observeDiagnostic(report),
    observeNamespaceOutcome: outcome => entryObserver.observeNamespaceOutcome(outcome),
    observeViewerHeartbeat: viewerHeartbeat.attach, runtimeContext: signalingRuntime,
    verifyAccessToken: (token) => verifyAccessToken(token, config) });
  const terminal = setupTerminal(io, {
    config,
    logger,
    audit: terminalAudit,
    ...terminalOptions,
    metrics: terminalMetrics,
    verifyAccessToken: (token) => verifyAccessToken(token, config),
  });
  // Legacy websocket/input.js is deliberately not mounted. Assert this when
  // Socket.IO exposes its namespace registry so accidental reintroduction
  // fails at startup instead of bypassing Terminal observer governance.
  if (io._nsps?.has?.('/input')) {
    throw new Error('[input] legacy input relay must remain unmounted');
  }

  app.get('/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  app.get('/api/status', (req, res) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      ...getConnectionStatus(signalingRuntime)
    });
  });

  app.post('/api/proof-admission', requireConfiguredAccessToken, (req, res) => {
    if (req.user.role !== 'viewer') return res.status(403).json({ error: 'Viewer role required' });
    const admission = issueProofAdmission(signalingRuntime);
    if (!admission) return res.status(409).json({ error: 'Active Viewer present' });
    res.setHeader('Cache-Control', 'no-store');
    return res.status(201).json({ admission });
  });

  function parseProofLease(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 3 || !['token', 'epoch', 'realm'].every((key) => Object.hasOwn(body, key))
      || typeof body.token !== 'string' || body.token.length < 16 || body.token.length > 128
      || !/^[A-Za-z0-9-]+$/.test(body.token) || !Number.isSafeInteger(body.epoch) || body.epoch < 0
      || typeof body.realm !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(body.realm)) return null;
    return body;
  }

  function requireViewerProofLease(req, res, next) {
    if (req.user.role !== 'viewer') return res.status(403).json({ error: 'Viewer role required' });
    const lease = parseProofLease(req.body);
    if (!lease) return res.status(400).json({ error: 'Invalid proof lease body' });
    req.proofLease = lease;
    return next();
  }

  // A healthy lab watchdog polls its proof five times per second.  Keep that
  // read-only route independent from release so routine observation cannot
  // exhaust the one operation that relinquishes the production admission.
  function createProofLeaseLimiter(max) {
    return rateLimit({
      windowMs: 60 * 1000,
      max,
      standardHeaders: true,
      legacyHeaders: false,
      // This middleware runs only after authentication and exact body
      // validation.  The hash keeps raw lease material out of limiter keys,
      // logs, and responses while isolating one proof from another.
      keyGenerator(req) {
        const lease = req.proofLease;
        return createHash('sha256').update(JSON.stringify([
          lease.realm, lease.epoch, lease.token,
        ])).digest('hex');
      },
      // This release of express-rate-limit has no per-key-generator
      // validation toggle.  The key is an explicit SHA-256 digest and never
      // falls back to req.ip, so disable its generic startup validator.
      validate: { default: false },
    });
  }

  const proofStatusLimiter = createProofLeaseLimiter(600);
  const proofReleaseLimiter = createProofLeaseLimiter(20);

  app.post('/api/proof-admission/status', requireConfiguredAccessToken, requireViewerProofLease, proofStatusLimiter, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ active: Boolean(signalingRuntime.hasProofAdmission(req.proofLease)) });
  });

  app.post('/api/proof-admission/release', requireConfiguredAccessToken, requireViewerProofLease, proofReleaseLimiter, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ released: Boolean(signalingRuntime.releaseProofAdmission(req.proofLease)) });
  });

  function buildSnapshotForRequest(req) {
    const requestedTurnServerId = String(
      req.query.turnServerId
      || req.get('x-wrd-turn-server-id')
      || '',
    ).trim();
    const connectionStatus = getConnectionStatus(signalingRuntime);
    return buildViewerBootstrapSnapshot({
      config,
      hostCapabilities: getHostCapabilities(signalingRuntime),
      hostOnline: Boolean(connectionStatus.hostOnline),
      turnServerId: requestedTurnServerId,
    });
  }

  app.get('/api/webrtc-config', requireConfiguredAccessToken, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(projectLegacyWebrtcConfig(buildSnapshotForRequest(req)));
  });

  app.get('/api/viewer-bootstrap', requireConfiguredAccessToken, (req, res) => {
    const startedAt = performance.now();
    const snapshot = buildSnapshotForRequest(req);
    res.setHeader('Cache-Control', 'no-store');
    structuredLogger.info({
      domain: 'viewer-bootstrap',
      event: 'viewer_bootstrap_served',
      meta: {
        serverProcessMs: Math.round((performance.now() - startedAt) * 100) / 100,
        hostOnline: snapshot.host.online,
        turnServerId: snapshot.webrtc.selectedTurnServerId,
      },
    });
    res.json(snapshot);
  });

  const turnSelfTestRunner = options.turnSelfTestRunner || createTurnSelfTestRunner();
  const turnSelfTestLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 6,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'turn-selftest-rate-limited' },
  });

  app.post('/api/turn-selftest', requireConfiguredAccessToken, turnSelfTestLimiter, async (req, res) => {
    try {
      const timeoutMs = Math.min(15000, Math.max(1000, Number(req.body?.timeoutMs) || 10000));
      const turnServerId = String(req.body?.turnServerId || '').trim();
      const result = await turnSelfTestRunner.runFromConfig(config, { timeoutMs, turnServerId });
      const hostCaps = getHostCapabilities(signalingRuntime);
      const hostFp = hostCaps.turnFingerprint || '';
      const hostTurnServerId = hostCaps.turnServerId || hostCaps.defaultTurnServerId || '';
      // Prefer fingerprint equality: Host may label the same node as `env`
      // when LaunchAgent exported TURN_* from the preferred json entry.
      const fingerprintMatch = Boolean(
        result.turnFingerprint
        && hostFp
        && result.turnFingerprint === hostFp,
      );
      return res.status(result.ok ? 200 : 422).json({
        ...result,
        turnServerId: result.turnServerId || turnServerId || '',
        hostTurnReady: Boolean(hostCaps.turnReady),
        hostTurnFingerprint: hostFp,
        hostTurnServerId,
        fingerprintMatch,
        turnServerIdMatch: Boolean(
          !turnServerId
          || !hostTurnServerId
          || turnServerId === hostTurnServerId
          || fingerprintMatch,
        ),
      });
    } catch (error) {
      logger.error?.('[turn-selftest] failed', error);
      return res.status(500).json({
        ok: false,
        code: 'turn-selftest-error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/diagnostics', requireConfiguredAccessToken, (req, res) => {
    const result = ingestDiagnosticPayload({
      role: req.user.role,
      viewerId: `http-${req.user.sub}`,
      userAgent: req.headers['user-agent'] || 'unknown',
      data: req.body,
      config,
      logger,
    });

    if (!result.accepted) {
      return res.status(result.error === 'viewer-only' ? 403 : 400).json({
        accepted: false,
        error: result.error,
      });
    }
    if (!result.duplicate) {
      try { runtimeEvidence.observeDiagnostic(result.report); } catch { /* Evidence is best effort. */ }
    }
    if (result.summaryEvent) {
      recentEventStore.append(result.summaryEvent);
      structuredLogger.info(result.summaryEvent);
    }

    if (!result.duplicate && signalingRuntime.connections.host) {
      signalingRuntime.connections.host.emit('diagnostic', result.report);
    }

    return res.status(202).json({
      ...(result.report.diagnosticId ? result.receipt : { accepted: true }),
      connectionAttemptId: result.connectionAttemptId,
    });
  });

  app.get('/api/admin/connection-summary', requireConfiguredAccessToken, (req, res) => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin role required' });
    }

    const items = loadRecentDiagnostics(200, { logger });
    return res.json({
      ...buildConnectionSummary(items),
      hostOnline: Boolean(signalingRuntime.connections.host),
      viewerCount: signalingRuntime.connections.viewers.size,
    });
  });

  app.get('/api/admin/connection-attempts', requireConfiguredAccessToken, (req, res) => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin role required' });
    }

    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(100, requestedLimit))
      : 50;
    const items = loadRecentDiagnostics(Math.max(limit * 4, 50), { logger });
    return res.json({
      items: dedupeDiagnosticsByAttempt(items).slice(0, limit),
    });
  });

  app.get('/api/admin/observability/summary', requireConfiguredAccessToken, (req, res) => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin role required' });
    }
    runtimeEvidence.observeRuntime(runtimeObserver.snapshot());
    try {
      const persisted = createDiagnosticStore({ dir: getDiagDir() }).listSummary({ from: 0, to: Date.now() });
      runtimeEvidence.observeSummaryCoverage(persisted.coverage);
    } catch { /* Missing/disabled persistence remains explicitly partial. */ }
    return res.json({ ...recentEventStore.summary(), runtime: runtimeObserver.snapshot(), evidence: runtimeEvidence.receipt() });
  });

  app.get('/api/admin/observability/recent', requireConfiguredAccessToken, (req, res) => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin role required' });
    }
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(200, requestedLimit))
      : 50;
    const domain = String(req.query.domain || '').trim();
    return res.json({
      items: recentEventStore.recent({ domain, limit }),
    });
  });

  app.get('/api/terminal/bootstrap', requireConfiguredAccessToken, (req, res) => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin role required' });
    }
    return res.json({
      enabled: config.enableTerminal,
      softWarnSessionCount: config.terminalSoftWarnSessionCount,
      allowPolling: Boolean(config.terminalAllowPolling ?? config.allowPolling ?? false),
      pool: terminal.sessionManager.getPoolSnapshot(),
    });
  });

  app.get('/api/admin/terminal/metrics', requireConfiguredAccessToken, (req, res) => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin role required' });
    }
    return res.json({
      metrics: terminalMetrics.snapshot(),
      pool: terminal.sessionManager.getPoolSnapshot(),
    });
  });

  return {
    app,
    server,
    io,
    config,
    terminal,
    terminalMetrics,
    terminalAudit,
    recentEventStore,
    structuredLogger,
    runtimeObserver,
    runtimeEvidence,
    signalingRuntime,
    entryObserver,
    async close(reason = 'system:shutdown') {
      viewerHeartbeat.stop();
      runtimeEvidence.stop();
      runtimeObserver.stop();
      try { entryObserver.stop(); } catch { /* Best-effort entry evidence. */ }
      if (typeof terminal?.close === 'function') {
        return terminal.close(reason);
      }
      return { closedSessionIds: [], failures: [], reason };
    },
  };
}

function startServer(options = {}) {
  const runtime = createServerApp(options);
  const port = runtime.config.port || 8080;
  runtime.server.listen(port, '0.0.0.0', () => {
    (options.logger || console).log?.(`Signal server listening on 0.0.0.0:${port}`);
  });
  return runtime;
}

async function startServerFromSource(options = {}) {
  const projectRoot = path.join(__dirname, '..');
  const build = options.buildWebClient || buildWebClient;
  const start = options.startServer || startServer;
  try {
    await build({
      sourceDir: path.join(projectRoot, 'web-client'),
      outDir: path.join(projectRoot, 'web-client', 'dist'),
    });
  } finally {
    if (!options.buildWebClient) {
      await (options.stopBuildService || stopBuildService)();
    }
  }
  return start(options.serverOptions || {});
}

function registerShutdownHandlers(runtime, options = {}) {
  if (registerShutdownHandlers._registered) {
    return;
  }
  registerShutdownHandlers._registered = true;
  const logger = options.logger || console;
  const timeoutMs = Math.max(1000, Number(options.shutdownTimeoutMs) || 10000);
  let shuttingDown = false;

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log?.(`[signal-server] ${signal} received, harvesting terminal sessions...`);
    const timer = setTimeout(() => {
      logger.error?.('[signal-server] shutdown timed out');
      process.exit(1);
    }, timeoutMs);
    timer.unref?.();
    try {
      const summary = await runtime.close('system:shutdown');
      if (summary?.failures?.length) {
        logger.error?.('[signal-server] terminal shutdown failures', summary.failures);
      }
      runtime.server.close(() => {
        clearTimeout(timer);
        process.exit(summary?.failures?.length ? 1 : 0);
      });
    } catch (error) {
      clearTimeout(timer);
      logger.error?.('[signal-server] shutdown failed', error);
      process.exit(1);
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

if (require.main === module) {
  startServerFromSource()
    .then((runtime) => {
      registerShutdownHandlers(runtime);
    })
    .catch((error) => {
      console.error('[web-assets] build failed:', error.message);
      process.exitCode = 1;
    });
}

module.exports = {
  createServerApp,
  startServer,
  startServerFromSource,
  requireAccessToken,
};
