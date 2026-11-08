(function registerMediaActivityLifecycle(globalObject) {
  const DEFAULT_HIDDEN_DELAY_MS = 750;
  const DEFAULT_IDLE_DELAY_MS = 30 * 60 * 1000;
  const MAX_DELAY_MS = 24 * 60 * 60 * 1000;
  const ACTIVITY_RESCHEDULE_MIN_MS = 250;

  function resolveTimer(options, name) {
    if (typeof options[name] === 'function') {
      return options[name];
    }
    if (options.timerLike && typeof options.timerLike[name] === 'function') {
      return options.timerLike[name].bind(options.timerLike);
    }
    if (typeof globalObject[name] === 'function') {
      return globalObject[name].bind(globalObject);
    }
    return null;
  }

  const MediaActivityLifecycle = {
    create(options = {}) {
      const documentLike = options.documentLike || globalObject.document || null;
      const windowLike = options.windowLike || globalObject.window || null;
      const setReason = typeof options.setReason === 'function' ? options.setReason : () => {};
      const setTimer = resolveTimer(options, 'setTimeout');
      const clearTimer = resolveTimer(options, 'clearTimeout');
      let hiddenDelayMs = normalizeDelay(options.hiddenDelayMs, DEFAULT_HIDDEN_DELAY_MS);
      let idleDelayMs = normalizeDelay(options.idleDelayMs, DEFAULT_IDLE_DELAY_MS);
      let idleConfigured = options.idleDelayMs !== undefined;
      let sessionActive = options.sessionActive !== false;
      let started = false;
      let hiddenTimer = null;
      let idleTimer = null;
      let hiddenApplied = false;
      let idleApplied = false;
      let lastActivityAt = null;

      function normalizeDelay(value, fallback) {
        const numeric = Number(value);
        if (!Number.isFinite(numeric) || numeric < 0) return fallback;
        return Math.min(MAX_DELAY_MS, Math.floor(numeric));
      }

      function clearPendingHidden() {
        if (hiddenTimer === null) {
          return;
        }
        if (clearTimer) {
          clearTimer(hiddenTimer);
        }
        hiddenTimer = null;
      }

      function clearPendingIdle() {
        if (idleTimer === null) return;
        if (clearTimer) clearTimer(idleTimer);
        idleTimer = null;
      }

      function clearIdleReason() {
        if (!idleApplied) return;
        idleApplied = false;
        setReason('user-idle', false);
      }

      function scheduleIdle() {
        clearPendingIdle();
        if (!started || !sessionActive || !idleConfigured || idleDelayMs <= 0 || !setTimer
            || (documentLike && documentLike.hidden)) return;
        idleTimer = setTimer(() => {
          idleTimer = null;
          if (!sessionActive || (documentLike && documentLike.hidden) || idleDelayMs <= 0) return;
          idleApplied = true;
          setReason('user-idle', true);
        }, idleDelayMs);
      }

      function scheduleHidden() {
        clearPendingHidden();
        if (!started || !sessionActive || hiddenDelayMs <= 0 || !setTimer) return;
        hiddenTimer = setTimer(() => {
          hiddenTimer = null;
          if (!sessionActive || !documentLike?.hidden || hiddenDelayMs <= 0) return;
          hiddenApplied = true;
          setReason('page-hidden', true);
        }, hiddenDelayMs);
      }

      function noteUserActivity() {
        if (!sessionActive || (documentLike && documentLike.hidden)) return;
        const now = Date.now();
        const wasIdle = idleApplied;
        clearIdleReason();
        if (!wasIdle && Number.isFinite(lastActivityAt)
            && Number.isFinite(now) && now - lastActivityAt < ACTIVITY_RESCHEDULE_MIN_MS) return;
        lastActivityAt = Number.isFinite(now) ? now : null;
        scheduleIdle();
      }

      function handleVisibilityChange() {
        if (!documentLike || !documentLike.hidden) {
          clearPendingHidden();
          setReason('page-hidden', false);
          hiddenApplied = false;
          clearIdleReason();
          lastActivityAt = null;
          scheduleIdle();
          return;
        }
        clearPendingIdle();
        scheduleHidden();
      }

      function handlePageHide() {
        clearPendingIdle();
        setReason('page-hide', true);
      }

      function handlePageShow() {
        setReason('page-hide', false);
        clearIdleReason();
        if (!documentLike?.hidden) scheduleIdle();
      }

      function setSessionActive(active) {
        sessionActive = Boolean(active);
        if (!sessionActive) {
          clearPendingHidden();
          clearPendingIdle();
          clearIdleReason();
          lastActivityAt = null;
          return sessionActive;
        }
        if (documentLike?.hidden) handleVisibilityChange();
        else if (idleConfigured) scheduleIdle();
        return sessionActive;
      }

      function setIdleDelayMs(value) {
        idleConfigured = true;
        idleDelayMs = normalizeDelay(value, DEFAULT_IDLE_DELAY_MS);
        if (idleDelayMs <= 0) {
          clearPendingIdle();
          clearIdleReason();
          lastActivityAt = null;
        } else if (sessionActive && !documentLike?.hidden) {
          scheduleIdle();
        }
        return idleDelayMs;
      }

      function setHiddenDelayMs(value) {
        hiddenDelayMs = normalizeDelay(value, DEFAULT_HIDDEN_DELAY_MS);
        if (hiddenDelayMs <= 0) {
          clearPendingHidden();
          if (hiddenApplied) {
            hiddenApplied = false;
            setReason('page-hidden', false);
          }
        } else if (sessionActive && documentLike?.hidden) {
          scheduleHidden();
        }
        return hiddenDelayMs;
      }

      function addListener(target, type, listener) {
        if (target && typeof target.addEventListener === 'function') {
          target.addEventListener(type, listener);
        }
      }

      function removeListener(target, type, listener) {
        if (target && typeof target.removeEventListener === 'function') {
          target.removeEventListener(type, listener);
        }
      }

      return {
        start() {
          if (started) {
            return;
          }
          started = true;
          addListener(documentLike, 'visibilitychange', handleVisibilityChange);
          addListener(windowLike, 'pagehide', handlePageHide);
          addListener(windowLike, 'pageshow', handlePageShow);
          ['pointerdown', 'pointermove', 'mousedown', 'mousemove', 'wheel', 'touchstart', 'touchmove', 'keydown']
            .forEach((type) => addListener(documentLike, type, noteUserActivity));
          if (documentLike?.hidden) handleVisibilityChange();
          else if (idleConfigured) scheduleIdle();
        },

        stop() {
          if (!started) {
            return;
          }
          started = false;
          clearPendingHidden();
          clearPendingIdle();
          clearIdleReason();
          lastActivityAt = null;
          removeListener(documentLike, 'visibilitychange', handleVisibilityChange);
          removeListener(windowLike, 'pagehide', handlePageHide);
          removeListener(windowLike, 'pageshow', handlePageShow);
          ['pointerdown', 'pointermove', 'mousedown', 'mousemove', 'wheel', 'touchstart', 'touchmove', 'keydown']
            .forEach((type) => removeListener(documentLike, type, noteUserActivity));
        },
        setSessionActive,
        setIdleDelayMs,
        setHiddenDelayMs,
        noteUserActivity,
        getSnapshot() {
          return {
            started,
            sessionActive,
            idleConfigured,
            idleDelayMs,
            hiddenDelayMs,
            idleApplied,
            hiddenApplied,
          };
        },
      };
    },
  };

  const api = { MediaActivityLifecycle };
  globalObject.MediaActivityLifecycle = MediaActivityLifecycle;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
