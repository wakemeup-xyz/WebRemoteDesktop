const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadRuntimeConfig(overrides = {}) {
  const storage = new Map();
  const context = {
    window: {
      location: { origin: 'http://localhost:5173' },
      __WRD_API_BASE__: undefined,
      ...(overrides.window || {}),
    },
    localStorage: {
      getItem(key) {
        return storage.has(key) ? storage.get(key) : null;
      },
      setItem(key, value) {
        storage.set(key, String(value));
      },
      removeItem(key) {
        storage.delete(key);
      },
      ...(overrides.localStorage || {}),
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  const source = fs.readFileSync(path.join(__dirname, 'runtime-config.js'), 'utf8');
  vm.runInContext(`${source}\nglobalThis.__RuntimeConfig = RuntimeConfig;`, context);
  return { RuntimeConfig: context.__RuntimeConfig, storage, context };
}

test('RuntimeConfig uses injected API base for localhost:5173 mappings', () => {
  const { RuntimeConfig } = loadRuntimeConfig({
    window: { __WRD_API_BASE__: 'http://127.0.0.1:8080/' },
  });

  assert.equal(RuntimeConfig.getApiBase(), 'http://127.0.0.1:8080');
  assert.equal(RuntimeConfig.getSocketBase(), 'http://127.0.0.1:8080');
  assert.equal(RuntimeConfig.url('/api/auth/verify'), 'http://127.0.0.1:8080/api/auth/verify');
});

test('RuntimeConfig falls back to localStorage then current origin', () => {
  const { RuntimeConfig, storage } = loadRuntimeConfig();

  storage.set('wrdApiBase', 'https://example.trycloudflare.com/');
  assert.equal(RuntimeConfig.getApiBase(), 'https://example.trycloudflare.com');

  storage.delete('wrdApiBase');
  assert.equal(RuntimeConfig.getApiBase(), 'http://localhost:5173');
});

test('RuntimeConfig uses default media activity thresholds and persists normalized settings', () => {
  const { RuntimeConfig, storage } = loadRuntimeConfig();

  assert.deepEqual({ ...RuntimeConfig.getMediaActivitySettings() }, {
    visibleIdleMs: 30 * 60 * 1000,
    hiddenPauseMs: 5 * 60 * 1000,
  });
  const settings = RuntimeConfig.setMediaActivitySettings({
    visibleIdleMs: 90 * 60 * 1000 + 500,
    hiddenPauseMs: 0,
  });
  assert.deepEqual({ ...settings }, {
    visibleIdleMs: 90 * 60 * 1000 + 500,
    hiddenPauseMs: 0,
  });
  assert.deepEqual({ ...RuntimeConfig.getMediaActivitySettings() }, { ...settings });
  assert.equal(storage.get('wrdMediaActivitySettings'), JSON.stringify(settings));
});

test('RuntimeConfig clamps invalid and oversized media activity values', () => {
  const { RuntimeConfig, storage } = loadRuntimeConfig();
  storage.set('wrdMediaActivitySettings', JSON.stringify({
    visibleIdleMs: -1,
    hiddenPauseMs: 48 * 60 * 60 * 1000 + 1,
  }));

  assert.deepEqual({ ...RuntimeConfig.getMediaActivitySettings() }, {
    visibleIdleMs: 30 * 60 * 1000,
    hiddenPauseMs: 24 * 60 * 60 * 1000,
  });
});
