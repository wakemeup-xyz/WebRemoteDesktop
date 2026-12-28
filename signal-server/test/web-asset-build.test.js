'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { buildWebClient, stopBuildService } = require('../scripts/build-web-client');

function copySourceFixture(t) {
  const source = path.resolve(__dirname, '../../web-client');
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-build-source-'));
  fs.cpSync(source, sourceDir, { recursive: true,
    filter: (src) => !path.relative(source, src).split(path.sep).includes('dist') });
  t.after(() => fs.rmSync(sourceDir, { recursive: true, force: true }));
  return sourceDir;
}

test('asset graph keeps desktop critical and Terminal optional sources separate', () => {
  const graph = require('../scripts/web-asset-graph');
  assert.deepEqual(graph.loginScripts, ['js/runtime-config.js', 'js/bounded-request.js', 'js/login.js']);
  assert.ok(graph.desktopScripts.indexOf('js/bounded-request.js') < graph.desktopScripts.indexOf('js/auth.js'));
  assert.ok(graph.desktopScripts.indexOf('js/asset-loader.js') < graph.desktopScripts.indexOf('js/terminal-loader.js'));
  assert.ok(graph.desktopScripts.includes('js/asset-loader.js'));
  assert.ok(graph.desktopScripts.includes('js/webrtc.js'));
  assert.ok(graph.desktopScripts.includes('js/chrome-layout.js'));
  assert.ok(graph.desktopScripts.includes('js/touch-input-adapter.js'));
  assert.ok(graph.desktopScripts.includes('js/mobile-text-input.js'));
  assert.ok(
    graph.desktopScripts.indexOf('js/touch-input-adapter.js') < graph.desktopScripts.indexOf('js/input.js'),
    'touch-input-adapter.js must load before input.js',
  );
  assert.ok(
    graph.desktopScripts.indexOf('js/mobile-text-input.js') < graph.desktopScripts.indexOf('js/input.js'),
    'mobile-text-input.js must load before input.js',
  );
  assert.ok(
    graph.desktopScripts.indexOf('js/chrome-layout.js') < graph.desktopScripts.indexOf('js/ui.js'),
    'chrome-layout.js must load before ui.js',
  );
  assert.ok(!graph.desktopScripts.includes('js/terminal.js'));
  assert.deepEqual(graph.terminalScripts, [
    'js/terminal-echo-controller.js',
    'js/terminal-composer.js',
    'js/terminal-input-gate.js',
    'js/terminal-turn-transport.js',
    'js/terminal-session-fsm.js',
    'js/terminal.js',
  ]);
  assert.equal(new Set(graph.desktopScripts).size, graph.desktopScripts.length);
  assert.equal(new Set(graph.terminalScripts).size, graph.terminalScripts.length);
});

test('viewer boot is deferred until the classic bundle has initialized later globals', () => {
  const sourceDir = path.join(__dirname, '..', '..', 'web-client');
  const source = fs.readFileSync(path.join(sourceDir, 'js/webrtc.js'), 'utf8');
  assert.match(
    source,
    /window\.__WRD_ASSETS__\s*&&[\s\S]*queueMicrotask\(\(\)\s*=>\s*bootViewerShell\(\)\)/,
    'bootViewerShell must not run synchronously before ChromeLayout and UI declarations',
  );
});

test('build emits deterministic first-party critical assets and lazy Terminal assets', async (t) => {
  const outA = fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-build-a-'));
  const outB = fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-build-b-'));
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-build-source-'));
  // Compare two builds of one immutable input snapshot, even during parallel implementation.
  fs.cpSync(path.join(__dirname, '..', '..', 'web-client'), sourceDir, {
    recursive: true, filter: (file) => path.basename(file) !== 'dist',
  });
  t.after(() => [outA, outB, sourceDir].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
  const a = await buildWebClient({ sourceDir, outDir: outA, now: () => 1000 });
  const b = await buildWebClient({ sourceDir, outDir: outB, now: () => 1000 });

  assert.deepEqual(a, b);
  const html = fs.readFileSync(path.join(outA, 'viewer.html'), 'utf8');
  assert.doesNotMatch(html, /cdn\.jsdelivr\.net|cdn\.socket\.io|fonts\.googleapis\.com|fonts\.gstatic\.com/);
  assert.equal((html.match(/<script[^>]+src=/g) || []).length, 1);
  assert.equal((html.match(/<link[^>]+rel=["']stylesheet["']/g) || []).length, 1);
  assert.match(html, /rel="preload"[^>]+as="script"/);
  assert.match(html, new RegExp(a.assets.desktopJs.replaceAll('.', '\\.')));
  assert.doesNotMatch(
    html,
    new RegExp(`<script[^>]+src="[^"]*${a.assets.terminalJs.replaceAll('.', '\\.')}"`),
  );
  assert.doesNotMatch(
    html,
    new RegExp(`<link[^>]+href="[^"]*${a.assets.terminalCss.replaceAll('.', '\\.')}"`),
  );
  for (const relative of Object.values(a.assets)) {
    assert.equal(fs.existsSync(path.join(outA, relative)), true, relative);
  }
  assert.ok(a.assets.terminalJs);
  assert.ok(a.assets.terminalCss);
  assert.ok(a.assets.desktopDeferredJs, 'deferred operator tools must be emitted');
  const desktopBundle = fs.readFileSync(path.join(outA, a.assets.desktopJs), 'utf8');
  const deferredBundle = fs.readFileSync(path.join(outA, a.assets.desktopDeferredJs), 'utf8');
  assert.match(desktopBundle, /createTerminalLoader/);
  assert.match(desktopBundle, /TouchInputAdapter/);
  assert.match(desktopBundle, /MobileTextInput/);
  assert.doesNotMatch(desktopBundle, /const TerminalPanel\s*=/);
  // Deferred tools implementations must not bloat the critical desktop path.
  // (webrtc may still reference optional globals via typeof guards.)
  // diagnostic-core collector stays critical; full panel stays deferred.
  assert.match(desktopBundle, /core collector ready|diagnostic-core/);
  assert.doesNotMatch(desktopBundle, /LatencyMonitor=\{|\[LatencyMonitor\] initialized/);
  assert.doesNotMatch(desktopBundle, /Log collector initialized/);
  assert.match(deferredBundle, /StunPortSearchController|TurnSelfTest|LatencyMonitor=\{|Log collector initialized/);
  assert.doesNotMatch(
    html,
    /<(?:script[^>]+src|link[^>]+href)="[^"]*(?:xterm|addon-fit|terminal\.[a-f0-9]+\.(?:js|css)|desktop-deferred)/i,
  );
  const viewerCss = fs.readFileSync(path.join(outA, a.assets.viewerCss), 'utf8');
  assert.match(viewerCss, /--chrome-top/);
  assert.match(viewerCss, /--text-secondary/);
});

test('build keeps previous dist when a subsequent build fails', async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-build-keep-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const sourceDir = copySourceFixture(t);
  const first = await buildWebClient({ sourceDir, outDir });
  assert.equal(fs.existsSync(path.join(outDir, 'asset-manifest.json')), true);
  const firstHtml = fs.readFileSync(path.join(outDir, 'viewer.html'), 'utf8');
  await assert.rejects(
    buildWebClient({ sourceDir: '/missing/web-client-after-success', outDir }),
    /missing|ENOENT/i,
  );
  assert.equal(fs.existsSync(path.join(outDir, 'asset-manifest.json')), true);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(outDir, 'asset-manifest.json'), 'utf8')),
    first,
  );
  assert.equal(fs.readFileSync(path.join(outDir, 'viewer.html'), 'utf8'), firstHtml);
});

test('build does not publish a manifest when an input is missing on empty outDir', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-build-fail-'));
  fs.rmSync(outDir, { recursive: true, force: true });
  await assert.rejects(
    buildWebClient({ sourceDir: '/missing/web-client', outDir }),
    /missing|ENOENT/i,
  );
  assert.equal(fs.existsSync(path.join(outDir, 'asset-manifest.json')), false);
});


test('temporary login build delivers one local bundle with a working bounded form controller', async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-login-build-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const sourceDir = copySourceFixture(t);
  const manifest = await buildWebClient({ sourceDir, outDir });
  const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
  assert.ok(manifest.assets.loginJs);
  assert.doesNotMatch(html, /<link[^>]+rel="stylesheet"|WRD_BUILD_LOGIN_STYLES/);
  assert.match(html, /<style>[\s\S]*--accent-primary:[\s\S]*\.login-container[\s\S]*<\/style>/);
  assert.ok(html.includes(`<link rel="preload" href="/${manifest.assets.loginJs}" as="script"`));
  assert.equal((html.match(/<script[^>]+src=/g) || []).length, 1);
  assert.match(html, new RegExp(`<script src="/${manifest.assets.loginJs.replaceAll('.', '\\.')}" defer>`));
  assert.doesNotMatch(html, /<script>\s*const API_BASE|https?:\/\/|WRD_BUILD_LOGIN_SCRIPTS/);

  let submit;
  const button = {};
  const input = { value: 'fixture', setAttribute() {}, removeAttribute() {} };
  const error = {};
  const form = { querySelector: () => button, addEventListener(name, listener) { if (name === 'submit') submit = listener; } };
  const elements = { loginForm: form, password: input, error, loginLoadRetry: { hidden: false } };
  const tokens = [];
  let calls = 0;
  const context = {
    AbortController, setTimeout, clearTimeout,
    document: { getElementById(id) { return elements[id]; } },
    window: { location: { origin: 'http://fixture', href: 'index.html' }, addEventListener() {} },
    sessionStorage: { setItem(key, value) { tokens.push([key, value]); } },
    localStorage: { getItem() { return null; }, removeItem() {} },
    fetch: async (url, options) => {
      calls++;
      assert.equal(url, 'http://fixture/api/auth/login');
      assert.deepEqual(JSON.parse(options.body), { password: 'fixture' });
      return { ok: true, status: 200, json: async () => ({ token: 'fixture-token' }) };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(outDir, manifest.assets.loginJs), 'utf8'), context);
  assert.equal(calls, 0, 'mount does not automatically submit a password');
  assert.equal(elements.loginLoadRetry.hidden, true);
  assert.equal(button.textContent, '登录');
  assert.equal(typeof submit, 'function');
  submit({ preventDefault() {} });
  assert.equal(button.disabled, true);
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.deepEqual(tokens, [['wrd_token', 'fixture-token']]);
  assert.equal(context.window.location.href, 'viewer.html');
  assert.equal(button.disabled, false);
});

test('stopBuildService is exported and startServerFromSource stops esbuild after default build', async () => {
  assert.equal(typeof stopBuildService, 'function');
  const buildModule = require('../scripts/build-web-client');
  const originalBuild = buildModule.buildWebClient;
  const serverPath = require.resolve('../server');
  const originalCache = require.cache[serverPath];
  const calls = [];

  buildModule.buildWebClient = async () => {
    calls.push('build');
    return { buildId: 'fixture' };
  };
  delete require.cache[serverPath];
  try {
    const { startServerFromSource } = require('../server');
    await startServerFromSource({
      stopBuildService: async () => { calls.push('stop'); },
      startServer: () => { calls.push('start'); return { ok: true }; },
    });
    assert.deepEqual(calls, ['build', 'stop', 'start']);
  } finally {
    buildModule.buildWebClient = originalBuild;
    if (originalCache) require.cache[serverPath] = originalCache;
    else delete require.cache[serverPath];
  }
});
