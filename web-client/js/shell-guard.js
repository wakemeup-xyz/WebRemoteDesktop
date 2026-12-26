(function installShellGuard(global) {
  const state = {
    coreInstalled: false,
    coreFailed: false,
    authVerified: false,
    authPending: true,
    queuedStart: false,
    startHandler: null,
    marks: [],
  };

  function nowMs() {
    if (global.performance && typeof global.performance.now === 'function') {
      return global.performance.now();
    }
    return 0;
  }

  function mark(name, detail = null) {
    state.marks.push({
      name: String(name).slice(0, 64),
      atMs: Math.round(nowMs() * 100) / 100,
      detail: detail == null ? null : detail,
    });
  }

  // Record HTML parse / shell availability immediately — never backfilled later.
  mark('html-shell');

  const CORE_DEADLINE_MS = 5000;
  const deadline = global.setTimeout(() => {
    if (!state.coreInstalled) failCore('页面资源加载超时');
  }, CORE_DEADLINE_MS);

  function setCoreControlsDisabled(disabled) {
    const nodes = global.document.querySelectorAll('[data-core-control]');
    for (let i = 0; i < nodes.length; i += 1) {
      nodes[i].disabled = disabled;
    }
  }
  // Disable controls once the body nodes exist. With deferred desktop-core,
  // installCore can run before DOMContentLoaded; never re-disable after that.
  if (global.document.readyState === 'loading') {
    global.document.addEventListener('DOMContentLoaded', () => {
      if (!state.coreInstalled) setCoreControlsDisabled(true);
      applyAuthGate();
    }, { once: true });
  } else {
    setCoreControlsDisabled(true);
    applyAuthGate();
  }

  function element(id) { return global.document.getElementById(id); }
  function setText(text) {
    const target = element('loadingText');
    if (target) target.textContent = text;
  }
  function applyAuthGate() {
    const start = element('startBtn');
    if (start) start.disabled = state.coreFailed;
  }
  function runQueuedStart() {
    if (!state.queuedStart || !state.coreInstalled || !state.authVerified) return;
    state.queuedStart = false;
    return state.startHandler();
  }
  function setAuthCheck(check) {
    state.authVerified = check?.state === 'verified';
    state.authPending = check?.state === 'unavailable' && check?.reason === 'superseded';
    if (!state.authVerified && !state.authPending) {
      state.queuedStart = false;
      setText('登录验证暂不可用，请重试验证');
    } else if (state.queuedStart && !state.authVerified) {
      setText('正在验证登录…');
    }
    applyAuthGate();
    runQueuedStart();
  }
  function acknowledgeStartClick() {
    mark('start-click');
    if (state.coreFailed) return false;
    if (!state.authVerified && !state.authPending) {
      state.queuedStart = false;
      setText('登录验证暂不可用，请重试验证');
      return false;
    }
    state.queuedStart = true;
    if (!state.coreInstalled) setText('正在加载必要资源…');
    else if (!state.authVerified) setText('正在验证登录…');
    return runQueuedStart();
  }
  function installCore(startHandler) {
    if (state.coreInstalled) return false;
    state.coreInstalled = true;
    state.coreFailed = false;
    state.startHandler = startHandler;
    global.clearTimeout(deadline);
    mark('core-interactive');
    const retry = element('coreRetryBtn');
    if (retry) retry.hidden = true;
    setText('页面资源已就绪');
    setCoreControlsDisabled(false);
    global.WebRTC?.syncChromeCapabilities?.();
    applyAuthGate();
    if (state.queuedStart && !state.authVerified) setText('正在验证登录…');
    runQueuedStart();
    return true;
  }
  function failCore(reason) {
    if (state.coreInstalled) return;
    state.queuedStart = false;
    state.coreFailed = true;
    applyAuthGate();
    mark('core-failed', reason);
    setText(reason || '页面资源加载失败');
    const retry = element('coreRetryBtn');
    if (retry) retry.hidden = false;
  }
  global.__WRD_SHELL__ = {
    mark,
    acknowledgeStartClick,
    installCore,
    setAuthCheck,
    failCore,
    coreDeadlineMs: CORE_DEADLINE_MS,
    sessionSnapshot: () => global.DesktopSessionState?.snapshot?.() || null,
    snapshot: () => ({
      coreInstalled: state.coreInstalled,
      authVerified: state.authVerified,
      queuedStart: state.queuedStart,
      marks: state.marks.map((entry) => ({ ...entry })),
    }),
  };
})(typeof window !== 'undefined' ? window : globalThis);
