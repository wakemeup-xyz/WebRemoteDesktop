// Pure diagnostic producer: importing it never starts timers, DOM work or requests.
(function installRuntimeDiagnostic(global) {
  const MAX_REPORT_BYTES = 128 * 1024;
  const MAX_SCOPE_BYTES = 32 * 1024;
  const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
  const bytes = value => unescape(encodeURIComponent(JSON.stringify(value))).length;
  const randomHash = () => {
    const words = new Uint32Array(4);
    if (global.crypto?.getRandomValues) global.crypto.getRandomValues(words);
    else for (let i = 0; i < words.length; i++) words[i] = Math.floor(Math.random() * 0x100000000);
    return Array.from(words, word => word.toString(16).padStart(8, '0')).join('');
  };
  const read = (getter, fallback, ...args) => {
    try { return typeof getter === 'function' ? (getter(...args) ?? fallback) : fallback; }
    catch (_) { return fallback; }
  };
  const DIAGNOSTIC_ADMISSION_TYPES = ['frame_timing', 'capture_stats', 'frame_trace_batch', 'loss_lab_host_trace_batch'];
  const DIAGNOSTIC_ADMISSION_REASONS = ['unsupported', 'serialization', 'oversized', 'unavailable', 'replaced',
    'closed', 'invalid_channel', 'invalid_buffer', 'congested', 'pressure', 'send_error'];
  function sanitizeDiagnosticAdmission(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const count = item => Number.isSafeInteger(item) && item >= 0 && item <= 999999999 ? item : null;
    const typeValue = kind => ({ sent: count(value.types?.[kind]?.sent), dropped: count(value.types?.[kind]?.dropped) });
    const types = Object.fromEntries(DIAGNOSTIC_ADMISSION_TYPES.map(kind => [kind, typeValue(kind)]));
    const reasons = Object.fromEntries(DIAGNOSTIC_ADMISSION_REASONS.map(reason => [reason, count(value.reasons?.[reason])]));
    return { types, reasons,
      legacyDropped: { ids: count(value.legacyDropped?.ids), metadata: count(value.legacyDropped?.metadata) },
      pressureActive: typeof value.pressureActive === 'boolean' ? value.pressureActive : null };
  }
  function sanitizeDataChannelWatchdog(value) {
    const fields = ['phase', 'timedOut', 'elapsedMs', 'remainingMs', 'extensions', 'pcState', 'iceState',
      'signalingState', 'sctpState', 'inputState', 'moveState', 'socketConnected', 'localDescriptionSet', 'remoteDescriptionSet'];
    const values = {};
    for (const key of fields) { try { values[key] = value?.[key]; } catch (_) { values[key] = null; } }
    const get = key => values[key];
    const enumeration = (key, values) => values.includes(get(key)) ? get(key) : null;
    const duration = (key, max) => typeof get(key) === 'number' && Number.isFinite(get(key))
      && get(key) >= 0 && get(key) <= max ? get(key) : null;
    const boolean = key => typeof get(key) === 'boolean' ? get(key) : null;
    return { phase: enumeration('phase', ['negotiation', 'channel-open', 'inactive']) || 'inactive',
      timedOut: get('timedOut') === true, elapsedMs: duration('elapsedMs', 3600000), remainingMs: duration('remainingMs', 30000),
      extensions: Number.isInteger(get('extensions')) && get('extensions') >= 0 && get('extensions') <= 2 ? get('extensions') : 0,
      pcState: enumeration('pcState', ['new', 'connecting', 'connected', 'disconnected', 'failed', 'closed']),
      iceState: enumeration('iceState', ['new', 'checking', 'connected', 'completed', 'failed', 'disconnected', 'closed']),
      signalingState: enumeration('signalingState', ['stable', 'have-local-offer', 'have-remote-offer', 'have-local-pranswer', 'have-remote-pranswer', 'closed']),
      sctpState: enumeration('sctpState', ['connecting', 'connected', 'closed']),
      inputState: enumeration('inputState', ['connecting', 'open', 'closing', 'closed']),
      moveState: enumeration('moveState', ['connecting', 'open', 'closing', 'closed']),
      socketConnected: boolean('socketConnected'), localDescriptionSet: boolean('localDescriptionSet'), remoteDescriptionSet: boolean('remoteDescriptionSet') };
  }
  function sanitizeSignalingFailure(value) {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) return null;
    const fields = ['scope', 'failureClass', 'transport', 'engineState', 'managerState',
      'socketConnected', 'socketActive', 'fallbackSelected', 'connectBudgetMs', 'ageMs'];
    const values = {};
    for (const key of fields) { try { values[key] = value[key]; } catch (_) { values[key] = null; } }
    const enumeration = (key, allowed, fallback) => allowed.includes(values[key]) ? values[key] : fallback;
    const boolean = key => typeof values[key] === 'boolean' ? values[key] : null;
    const duration = (key, max) => typeof values[key] === 'number' && Number.isFinite(values[key])
      && values[key] >= 0 && values[key] <= max ? values[key] : null;
    return { scope: 'last-connect-error',
      failureClass: enumeration('failureClass', ['timeout', 'transport-error', 'auth-required', 'auth-invalid', 'unknown'], 'unknown'),
      transport: enumeration('transport', ['websocket', 'polling', 'unknown'], 'unknown'),
      engineState: enumeration('engineState', ['opening', 'open', 'closing', 'closed', 'unknown'], 'unknown'),
      managerState: enumeration('managerState', ['opening', 'open', 'closed', 'unknown'], 'unknown'),
      socketConnected: boolean('socketConnected'), socketActive: boolean('socketActive'), fallbackSelected: boolean('fallbackSelected'),
      connectBudgetMs: duration('connectBudgetMs', 30000), ageMs: duration('ageMs', 3600000) };
  }
  function sanitizeControlHeartbeat(value, includeFailure = true) {
    if (!value || typeof value !== 'object') return null;
    const fields = ['supported', 'ackBudgetMs', 'pending', 'pendingAgeMs', 'lastAckAgeMs', 'lastAckRttMs',
      'maxAckRttMs', 'sent', 'acknowledged', 'timeouts', 'rejected', 'reason', 'lastFailureAgeMs', 'lastFailure',
      'staleRejections', 'heartbeatScopeVersion', 'heartbeatScopeIdPresent',
      'tickDelayMs', 'sendGapMs', 'timeoutDelayMs', 'hiddenAtSend', 'hiddenAtTimeout', 'sendTransport',
      'sendQueuedPackets', 'sendBufferedBytes', 'timeoutQueuedPackets', 'timeoutBufferedBytes',
      'consecutiveTimeouts', 'reconnectThreshold', 'currentScopeSequence', 'lastAcknowledgedSequence'];
    const values = {};
    for (const key of fields) { try { values[key] = value[key]; } catch (_) { values[key] = null; } }
    const duration = (key, max = 999999999) => typeof values[key] === 'number' && Number.isFinite(values[key])
      && values[key] >= 0 && values[key] <= max ? values[key] : null;
    const count = key => Number.isSafeInteger(values[key]) && values[key] >= 0
      && values[key] <= 999999999 ? values[key] : null;
    const result = { supported: typeof values.supported === 'boolean' ? values.supported : null,
      ackBudgetMs: values.ackBudgetMs === 2500 ? 2500 : null,
      consecutiveTimeouts: Number.isInteger(values.consecutiveTimeouts) && values.consecutiveTimeouts >= 0
        && values.consecutiveTimeouts <= 2 ? values.consecutiveTimeouts : null,
      reconnectThreshold: values.reconnectThreshold === 2 ? 2 : null,
      currentScopeSequence: Number.isSafeInteger(values.currentScopeSequence) && values.currentScopeSequence >= 1
        ? values.currentScopeSequence : null,
      lastAcknowledgedSequence: Number.isSafeInteger(values.lastAcknowledgedSequence) && values.lastAcknowledgedSequence >= 1
        ? values.lastAcknowledgedSequence : null,
      heartbeatScopeVersion: values.heartbeatScopeVersion === 1 ? 1 : null,
      heartbeatScopeIdPresent: typeof values.heartbeatScopeIdPresent === 'boolean' ? values.heartbeatScopeIdPresent : null,
      pending: typeof values.pending === 'boolean' ? values.pending : null,
      pendingAgeMs: duration('pendingAgeMs'), lastAckAgeMs: duration('lastAckAgeMs'),
      sendGapMs: duration('sendGapMs'), tickDelayMs: duration('tickDelayMs'), timeoutDelayMs: duration('timeoutDelayMs'),
      hiddenAtSend: typeof values.hiddenAtSend === 'boolean' ? values.hiddenAtSend : null,
      hiddenAtTimeout: typeof values.hiddenAtTimeout === 'boolean' ? values.hiddenAtTimeout : null,
      sendTransport: ['websocket', 'polling'].includes(values.sendTransport) ? values.sendTransport : null,
      sendQueuedPackets: count('sendQueuedPackets'), sendBufferedBytes: count('sendBufferedBytes'),
      timeoutQueuedPackets: count('timeoutQueuedPackets'), timeoutBufferedBytes: count('timeoutBufferedBytes'),
      // ACK RTT includes scheduling, transport and Signal processing, not only network transit.
      lastAckRttMs: duration('lastAckRttMs', 2500), maxAckRttMs: duration('maxAckRttMs', 2500),
      sent: count('sent'), acknowledged: count('acknowledged'), timeouts: count('timeouts'), rejected: count('rejected'),
      staleRejections: count('staleRejections'),
      reason: ['none', 'sent', 'acknowledged', 'ack-timeout', 'rejected', 'stale-rejection', 'legacy-unscoped-rejection'].includes(values.reason)
        ? values.reason : null };
    if (includeFailure && values.lastFailure && typeof values.lastFailure === 'object') {
      result.lastFailureAgeMs = duration('lastFailureAgeMs');
      result.lastFailure = sanitizeControlHeartbeat(values.lastFailure, false);
    }
    return result;
  }
  function boundRuntimeDiagnostic(payload) {
    const result = clone(payload);
    result.truncation = { dropped: Number.isSafeInteger(result.truncation?.dropped) ? result.truncation.dropped : 0 };
    const trace = result.inputTrace;
    if (Array.isArray(trace?.events)) {
      while (trace.events.length > 256 || (trace.events.length && bytes(trace) > 64 * 1024)) {
        trace.events.shift(); result.truncation.dropped++;
      }
    }
    // Required explanation and M1 snapshot survive clipping of optional context.
    for (const key of ['logs', 'events', 'probeResults', 'inputChannelTimeline']) {
      while (Array.isArray(result[key]) && result[key].length && bytes(result) > MAX_REPORT_BYTES) {
        result[key].shift(); result.truncation.dropped++;
      }
    }
    if (bytes(result) > MAX_REPORT_BYTES) {
      const trace = result.inputTrace || {};
      while (Array.isArray(trace.events) && trace.events.length && bytes(result) > MAX_REPORT_BYTES) {
        trace.events.shift(); result.truncation.dropped++;
      }
    }
    for (const key of ['network', 'terminal', 'traceSummary', 'inputState', 'inputTrace', 'startup', 'resources', 'adaptiveMedia', 'recommendation']) {
      if (bytes(result) <= MAX_REPORT_BYTES) break;
      result[key] = key === 'resources' ? null : (key === 'startup'
        ? { dataChannelWatchdog: sanitizeDataChannelWatchdog(result.startup?.dataChannelWatchdog), signalingFailure: sanitizeSignalingFailure(result.startup?.signalingFailure) } : {});
      result.truncation.dropped++;
    }
    // A malformed producer must not turn a bounded report into an unbounded write.
    if (bytes(result) > MAX_REPORT_BYTES) {
      result.latency = null; result.latencyStatus = 'collector-unavailable'; result.truncation.dropped++;
    }
    if (Array.isArray(result.logs) || (result.logReceipt && typeof result.logReceipt === 'object')) {
      const previous = result.logReceipt && typeof result.logReceipt === 'object' ? result.logReceipt : {};
      const reported = Number.isSafeInteger(previous.reported) ? previous.reported : result.logs?.length ?? null;
      const retained = Number.isSafeInteger(previous.retained) ? previous.retained : 0;
      const redacted = Number.isSafeInteger(previous.redacted) ? previous.redacted : reported;
      const dropped = Number.isSafeInteger(result.truncation?.dropped) ? result.truncation.dropped : 0;
      const state = dropped > 0 ? 'truncated' : (reported === null ? 'unknown' : reported === 0 ? 'empty' : 'valid');
      result.logReceipt = { state, reported, retained, redacted, dropped };
    }
    return result;
  }
  const storageIdentities = new Map();
  function storageHash(value) {
    if (!value) return null;
    if (!storageIdentities.has(value)) storageIdentities.set(value, randomHash());
    while (storageIdentities.size > 128) storageIdentities.delete(storageIdentities.keys().next().value);
    return storageIdentities.get(value);
  }
  // Shared by browser replay and the daily Signal summary. No wire payloads,
  // connection IDs, user input or arbitrary reason strings cross this boundary.
  const REPORT_REASONS = new Set([
    'manual', 'manual-disconnect', 'signal-connect-error', 'negotiation-timeout',
    'input-ack-timeout', 'input-gate-unexpected', 'recovery-failed', 'lease-expired',
    'pc-failed', 'pc-disconnected', 'pc-closed', 'ice-disconnected', 'ice-failed', 'ice-closed',
    'dc-error', 'dc-closed', 'dc-stuck', 'dc-dead-on-resume', 'offer-error',
    'paint-pending-timeout', 'media-stalled', 'direct-failed-suggest-relay', 'relay-failed-suggest-tunnel',
    'relay-reconnect-exhausted', 'stun-port-search-exhausted', 'strict-stun-exhausted',
  ]);
  const diagnosticReportReason = reason => REPORT_REASONS.has(reason) ? reason : null;
  function compactResetTrace(event) {
    if (event?.action !== 'reset' || !['ack', 'ack-timeout', 'transport-send', 'recovery'].includes(event.stage)
      || !['keyboard', 'pointer', 'mouse'].includes(event.inputType)) return null;
    const clean = { stage: event.stage, action: 'reset', inputType: event.inputType };
    for (const key of ['accepted', 'cycleOwned', 'wireAccepted']) {
      if (typeof event[key] === 'boolean') clean[key] = event[key];
    }
    for (const key of ['seq', 'appliedSeq', 'leaseEpoch']) {
      if (Number.isSafeInteger(event[key]) && event[key] >= 0 && event[key] <= 0x7fffffff) clean[key] = event[key];
    }
    for (const key of ['transport', 'receivingTransport']) {
      if (['datachannel', 'socket', 'none'].includes(event[key])) clean[key] = event[key];
    }
    if (['accepted', 'old-socket', 'old-attempt', 'lease-mismatch', 'source-mismatch', 'mirror-not-authorized',
      'sequence-invalid', 'duplicate', 'unknown-pending', 'legacy-unscoped-rejection', 'invalid-shape']
      .includes(event.decision)) clean.decision = event.decision;
    if (['applied', 'duplicate', 'stale', 'timeout', 'rejected', 'revoked', 'sequence-gap', 'resync-required',
      'stale-lease', 'invalid-input', 'unsupported-code', 'execution-failed'].includes(event.status)) clean.status = event.status;
    if (['lease-expired', 'unauthorized', 'wrong-attempt', 'late-ack'].includes(event.reason)) clean.reason = event.reason;
    return clean;
  }
  function compactRecoveryFlags(recovery) {
    if (!recovery || typeof recovery !== 'object') return null;
    const clean = {};
    for (const key of ['contextRecoveryRequired', 'pendingWithoutLease', 'keyboardConfirmed', 'mouseConfirmed', 'retryAvailable']) {
      if (typeof recovery[key] === 'boolean') clean[key] = recovery[key];
    }
    if (['idle', 'waiting', 'recovered', 'failed'].includes(recovery.state)) clean.state = recovery.state;
    if (['input-capacity', 'recovery-timeout', 'mouse-reset-send-failed', 'keyboard-reset-send-failed',
      'mouse-reset-ack-stale-lease', 'keyboard-reset-ack-stale-lease'].includes(recovery.reason)) {
      clean.reason = recovery.reason;
    }
    return Object.keys(clean).length ? clean : null;
  }
  // localStorage is also persistence: retain failure measurements, never raw IDs or UI content.
  function runtimeDiagnosticForStorage(payload, metricNames = []) {
    if (!payload.diagnosticId) return clone(payload); // Legacy entries retain their existing compatibility path.
    const safeNumber = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
    const digest = value => typeof value === 'string' && /^[a-f0-9]{16,64}$/.test(value) ? value : null;
    const latency = snapshot => snapshot ? { schemaVersion: 3, windowMs: 5000,
      scope: snapshot.scope ? { attemptHash: digest(snapshot.scope.attemptHash) || storageHash(snapshot.scope.connectionAttemptId),
        generation: safeNumber(snapshot.scope.generation), leaseEpoch: safeNumber(snapshot.scope.leaseEpoch) } : null,
      metrics: Object.fromEntries(metricNames.filter(name => snapshot.metrics?.[name]).map(name => [name, Object.fromEntries(
        ['last', 'p50', 'p95', 'count', 'available', 'lastSampleAgeMs'].map(key => [key, key === 'available' ? snapshot.metrics[name][key] === true : safeNumber(snapshot.metrics[name][key])]))])),
      outcomes: Object.fromEntries(['sent', 'acked', 'rejected', 'timedOut', 'late', 'cancelled', 'dropped', 'unmatched']
        .map(name => [name, safeNumber(snapshot.outcomes?.[name]) || 0])),
    } : null;
    const trace = payload.inputTrace || {};
    const recovery = compactRecoveryFlags(payload.inputState?.recovery);
    const rawReceipt = payload.logReceipt && typeof payload.logReceipt === 'object' ? payload.logReceipt : null;
    const receiptStates = ['empty', 'valid', 'unknown', 'truncated', 'failed'];
    const logReceipt = rawReceipt && receiptStates.includes(rawReceipt.state) ? {
      state: rawReceipt.state,
      reported: safeNumber(rawReceipt.reported), retained: safeNumber(rawReceipt.retained),
      redacted: safeNumber(rawReceipt.redacted), dropped: safeNumber(rawReceipt.dropped),
    } : undefined;
    const rawFrameTrace = payload.traceSummary?.frameTrace;
    const frameTrace = rawFrameTrace && typeof rawFrameTrace === 'object' ? {
      acceptanceState: rawFrameTrace.acceptanceState === 'UNALIGNED' ? 'UNALIGNED' : 'PENDING',
      ...Object.fromEntries(['pendingFrames', 'pendingTraces', 'seenIdentities', 'matchedCount',
        'droppedTraceCount', 'invalidBatchCount', 'staleTraceCount', 'conflictingTraceCount']
        .map(key => [key, safeNumber(rawFrameTrace[key])])),
      ...Object.fromEntries(['ringDropCount', 'expiredFrameCount', 'expiredTraceCount', 'hostDroppedTraceCount']
        .filter(key => Object.hasOwn(rawFrameTrace, key))
        .map(key => [key, safeNumber(rawFrameTrace[key])])),
      ...(rawFrameTrace.stageCoverage && typeof rawFrameTrace.stageCoverage === 'object' ? {
        stageCoverage: {
          sampleCount: safeNumber(rawFrameTrace.stageCoverage.sampleCount),
          observed: Object.fromEntries(['grab', 'age_at_recv', 'worker_queue', 'prepare', 'build',
            'reformat', 'encode', 'packetize', 'encode_total']
            .map(key => [key, safeNumber(rawFrameTrace.stageCoverage.observed?.[key])])),
        },
      } : {}),
    } : undefined;
    const diagnosticAdmission = sanitizeDiagnosticAdmission(payload.traceSummary?.diagnosticAdmission);
    return { schemaVersion: 3, diagnosticId: digest(payload.diagnosticId), reason: diagnosticReportReason(payload.reason),
      trigger: ['manual', 'auto-failure'].includes(payload.trigger) ? payload.trigger : null,
      connectionAttemptId: storageHash(payload.connectionAttemptId),
      captured: clone(payload.captured), build: clone(payload.build), latencyStatus: payload.latencyStatus,
      latency: latency(payload.latency), inputState: recovery ? { recovery } : {},
      ...(logReceipt ? { logReceipt } : {}),
      ...(payload.traceSummary?.controlHeartbeat || frameTrace || diagnosticAdmission ? { traceSummary: {
        ...(payload.traceSummary?.controlHeartbeat
          ? { controlHeartbeat: sanitizeControlHeartbeat(payload.traceSummary.controlHeartbeat) } : {}),
        ...(frameTrace ? { frameTrace } : {}),
        ...(diagnosticAdmission ? { diagnosticAdmission } : {}),
      } } : {}),
      inputTrace: { schemaVersion: 3, traceNowMs: safeNumber(trace.traceNowMs),
        counters: Object.fromEntries(Object.entries(trace.counters || {}).filter(([key, value]) => /^[a-zA-Z]{1,40}$/.test(key) && Number.isSafeInteger(value) && value >= 0)),
        events: (trace.events || []).slice(-256).map(event => ({ at: safeNumber(event.at), inputIdHash: digest(event.inputIdHash),
          ...compactResetTrace(event) })) },
      startup: { dataChannelWatchdog: sanitizeDataChannelWatchdog(payload.startup?.dataChannelWatchdog), signalingFailure: sanitizeSignalingFailure(payload.startup?.signalingFailure) }, resources: null, truncation: clone(payload.truncation || { dropped: 0 }),
      scopeEnded: { events: (payload.scopeEnded?.events || []).map(event => ({ eventIdHash: digest(event.eventIdHash), endedAtMs: event.endedAtMs, snapshot: latency(event.snapshot) })),
        dropped: payload.scopeEnded?.dropped || 0 },
    };
  }
  function createRuntimeDiagnosticBuilder({ nowMs = () => performance.now(), wallNow = () => new Date().toISOString(),
    getScope, getBuild, getInput, getStartup, getResources, getLatency, getControlHeartbeat, takeClosedScopeSummaries,
  } = {}) {
    const bootIdHash = randomHash();
    let events = []; let dropped = 0;
    // Only digest tombstones are retained. Ten pending reports can each reference
    // at most four events; core removes confirmed references from all of them on ACK.
    const confirmedEvents = new Map();
    const prune = now => {
      for (const [id, confirmedAt] of confirmedEvents) {
        if (now < confirmedAt || now - confirmedAt > 60000) confirmedEvents.delete(id);
      }
      while (confirmedEvents.size > 40) confirmedEvents.delete(confirmedEvents.keys().next().value);
      const fresh = events.filter(event => now >= event.endedAtMs && now - event.endedAtMs <= 60000);
      dropped += events.length - fresh.length; events = fresh;
      while (events.length > 4 || bytes({ events, confirmed: [...confirmedEvents] }) > MAX_SCOPE_BYTES) { events.shift(); dropped++; }
    };
    const build = ({ reason = null } = {}) => {
      const monotonicMs = read(nowMs, 0);
      prune(monotonicMs);
      // This is the only M1 drain. Retries transmit the captured object, never call build.
      const closed = read(takeClosedScopeSummaries, null, { nowMs: monotonicMs });
      if (closed) {
        dropped += Number.isSafeInteger(closed.dropped) && closed.dropped >= 0 ? closed.dropped : 0;
        for (const summary of (closed.summaries || [])) {
          events.push({ eventIdHash: randomHash(), endedAtMs: summary.endedAtMs, snapshot: clone(summary.snapshot) });
        }
        prune(monotonicMs);
      }
      const scope = read(getScope, null);
      const latency = read(getLatency, null, { nowMs: monotonicMs, scope });
      const input = read(getInput, {});
      const startup = read(getStartup, {});
      const controlHeartbeat = sanitizeControlHeartbeat(read(getControlHeartbeat, null));
      return boundRuntimeDiagnostic({ schemaVersion: 3, diagnosticId: randomHash(), reason,
        captured: { wallTime: read(wallNow, null), monotonicMs, bootIdHash },
        build: read(getBuild, { id: null, builtAt: null }),
        latencyStatus: latency ? 'available' : 'collector-unavailable', latency,
        inputState: input.inputState || {}, inputTrace: input.inputTrace || {},
        ...(controlHeartbeat ? { traceSummary: { controlHeartbeat } } : {}),
        startup: { ...startup, dataChannelWatchdog: sanitizeDataChannelWatchdog(startup?.dataChannelWatchdog), signalingFailure: sanitizeSignalingFailure(read(() => startup?.signalingFailure, null)) }, resources: read(getResources, null),
        scopeEnded: { events: clone(events), dropped },
      });
    };
    build.prepareReplay = payload => {
      prune(read(nowMs, 0));
      const result = clone(payload);
      if (result.scopeEnded) {
        const owned = new Set(events.map(event => event.eventIdHash));
        const original = result.scopeEnded.events || [];
        result.scopeEnded.events = original.filter(event => owned.has(event.eventIdHash));
        result.scopeEnded.dropped += original.filter(event => !owned.has(event.eventIdHash) && !confirmedEvents.has(event.eventIdHash)).length;
      }
      return result;
    };
    build.acknowledge = ids => {
      const now = read(nowMs, 0);
      for (const id of (ids || [])) confirmedEvents.set(id, now);
      events = events.filter(event => !confirmedEvents.has(event.eventIdHash));
      prune(now);
    };
    return build;
  }
  const api = { sanitizeControlHeartbeat, sanitizeSignalingFailure, sanitizeDataChannelWatchdog,
    sanitizeDiagnosticAdmission, createRuntimeDiagnosticBuilder, boundRuntimeDiagnostic,
    runtimeDiagnosticForStorage, runtimeDiagnosticBytes: bytes };
  Object.assign(global, api);
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ...api, compactResetTrace, compactRecoveryFlags, diagnosticReportReason };
  }
}(typeof globalThis !== 'undefined' ? globalThis : this));
