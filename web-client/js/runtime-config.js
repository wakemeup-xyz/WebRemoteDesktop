const RuntimeConfig = {
  MEDIA_ACTIVITY_SETTINGS_KEY: 'wrdMediaActivitySettings',
  DEFAULT_MEDIA_ACTIVITY_SETTINGS: Object.freeze({
    visibleIdleMs: 30 * 60 * 1000,
    hiddenPauseMs: 5 * 60 * 1000,
  }),

  normalizeMediaActivityTimeout(value, fallback) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return fallback;
    return Math.min(24 * 60 * 60 * 1000, Math.floor(numeric));
  },

  normalizeMediaActivitySettings(value = {}) {
    const defaults = this.DEFAULT_MEDIA_ACTIVITY_SETTINGS;
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return {
      visibleIdleMs: this.normalizeMediaActivityTimeout(source.visibleIdleMs, defaults.visibleIdleMs),
      hiddenPauseMs: this.normalizeMediaActivityTimeout(source.hiddenPauseMs, defaults.hiddenPauseMs),
    };
  },

  getMediaActivitySettings() {
    let stored = null;
    try {
      stored = JSON.parse(localStorage.getItem(this.MEDIA_ACTIVITY_SETTINGS_KEY) || 'null');
    } catch (_error) {
      stored = null;
    }
    return this.normalizeMediaActivitySettings(stored);
  },

  setMediaActivitySettings(value = {}) {
    const settings = this.normalizeMediaActivitySettings(value);
    try {
      localStorage.setItem(this.MEDIA_ACTIVITY_SETTINGS_KEY, JSON.stringify(settings));
    } catch (_error) {
      // Private browsing and quota failures must not block the Viewer.
    }
    return settings;
  },

  resetMediaActivitySettings() {
    return this.setMediaActivitySettings(this.DEFAULT_MEDIA_ACTIVITY_SETTINGS);
  },

  normalizeBase(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    return raw.replace(/\/+$/, '');
  },

  getApiBase() {
    const injected = this.normalizeBase(window.__WRD_API_BASE__);
    if (injected) return injected;

    const stored = this.normalizeBase(localStorage.getItem('wrdApiBase'));
    if (stored) return stored;

    return this.normalizeBase(window.location.origin);
  },

  getSocketBase() {
    return this.getApiBase();
  },

  url(path) {
    const normalizedPath = String(path || '').startsWith('/')
      ? String(path || '')
      : `/${path || ''}`;
    return `${this.getApiBase()}${normalizedPath}`;
  },
};
