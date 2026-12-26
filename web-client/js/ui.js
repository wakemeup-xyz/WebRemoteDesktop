const UI = {
  getDesktopSessionSnapshot() {
    return typeof WebRTC !== 'undefined' && typeof WebRTC.getDesktopSessionSnapshot === 'function'
      ? WebRTC.getDesktopSessionSnapshot()
      : null;
  },

  canUseDesktopControls() {
    const snapshot = this.getDesktopSessionSnapshot();
    return snapshot ? snapshot.canInput === true : false;
  },

  init() {
    if (typeof ChromeLayout !== 'undefined') ChromeLayout.init();
    this.setupResolutionModal();
    this.setupMediaActivitySettings();
    this.setupControlButtons();
    this.setupMobileFullscreenStatus();
  },

  setupMobileFullscreenStatus() {
    const target = document.getElementById('mobileFullscreenStatus');
    const connection = document.getElementById('connectionStatus');
    const control = document.getElementById('controlStatus');
    if (!target || !connection || !control) return;
    const update = () => { target.textContent = `${connection.textContent} · ${control.textContent}`; };
    update();
    if (typeof MutationObserver !== 'undefined') {
      const observer = new MutationObserver(update);
      observer.observe(connection, { childList: true, characterData: true, subtree: true });
      observer.observe(control, { childList: true, characterData: true, subtree: true });
    }
  },
  
  setupResolutionModal() {
    // webrtc.js owns open/apply/close handlers for the resolution modal.
    // UI only keeps the adaptive-resolution checkbox in sync.
    const adaptiveToggle = document.getElementById('adaptiveResolutionToggle');
    if (adaptiveToggle && !adaptiveToggle.dataset.boundUi) {
      adaptiveToggle.dataset.boundUi = '1';
      if (typeof WebRTC !== 'undefined') {
        adaptiveToggle.checked = WebRTC.adaptiveResolutionEnabled === true;
      }
      adaptiveToggle.addEventListener('change', () => {
        if (typeof WebRTC !== 'undefined' && typeof WebRTC.setAdaptiveResolutionEnabled === 'function') {
          WebRTC.setAdaptiveResolutionEnabled(adaptiveToggle.checked);
        }
      });
    }
  },

  setupMediaActivitySettings() {
    const openBtn = document.getElementById('mediaActivitySettingsBtn');
    const modal = document.getElementById('mediaActivitySettingsModal');
    const visibleInput = document.getElementById('visibleIdleMinutes');
    const hiddenInput = document.getElementById('hiddenPauseMinutes');
    const status = document.getElementById('mediaActivitySettingsStatus');
    const applyBtn = document.getElementById('applyMediaActivitySettings');
    const resetBtn = document.getElementById('resetMediaActivitySettings');
    const closeBtn = document.getElementById('closeMediaActivitySettings');
    const title = document.getElementById('mediaActivitySettingsTitle');
    if (!openBtn || !modal || !visibleInput || !hiddenInput || !applyBtn || !resetBtn || !closeBtn) return;
    if (openBtn.dataset.boundUi) return;
    openBtn.dataset.boundUi = '1';

    const setOpen = (open) => {
      modal.hidden = !open;
      modal.classList.toggle('hidden', !open);
      modal.setAttribute('aria-hidden', String(!open));
      if (open) title?.focus?.();
      if (typeof WebRTC !== 'undefined') WebRTC.syncChromeCapabilities?.();
    };

    const readSettings = () => {
      const settings = typeof WebRTC !== 'undefined' && typeof WebRTC.getMediaActivitySettings === 'function'
        ? WebRTC.getMediaActivitySettings()
        : { visibleIdleMs: 30 * 60 * 1000, hiddenPauseMs: 5 * 60 * 1000 };
      visibleInput.value = String(Math.round(Number(settings.visibleIdleMs || 0) / 60000));
      hiddenInput.value = String(Math.round(Number(settings.hiddenPauseMs || 0) / 60000));
    };

    const setStatus = (message = '') => {
      if (status) status.textContent = message;
    };

    const parseMinutes = (input) => {
      const value = Number(input.value);
      if (!Number.isInteger(value) || value < 0 || value > 1440) return null;
      return value;
    };

    openBtn.addEventListener('click', () => {
      readSettings();
      setStatus('');
      if (typeof ChromeLayout !== 'undefined') ChromeLayout.toggleMoreMenu?.(false);
      setOpen(true);
    });
    closeBtn.addEventListener('click', () => setOpen(false));
    modal.addEventListener('click', (event) => {
      if (event.target === modal) setOpen(false);
    });
    resetBtn.addEventListener('click', () => {
      const defaults = typeof RuntimeConfig !== 'undefined'
        ? RuntimeConfig.DEFAULT_MEDIA_ACTIVITY_SETTINGS
        : { visibleIdleMs: 30 * 60 * 1000, hiddenPauseMs: 5 * 60 * 1000 };
      visibleInput.value = String(Math.round(defaults.visibleIdleMs / 60000));
      hiddenInput.value = String(Math.round(defaults.hiddenPauseMs / 60000));
      setStatus('已填入默认值，点击保存后生效');
    });
    applyBtn.addEventListener('click', () => {
      const visibleMinutes = parseMinutes(visibleInput);
      const hiddenMinutes = parseMinutes(hiddenInput);
      if (visibleMinutes === null || hiddenMinutes === null) {
        setStatus('请输入 0 到 1440 之间的整数分钟');
        return;
      }
      if (typeof WebRTC !== 'undefined' && typeof WebRTC.setMediaActivitySettings === 'function') {
        WebRTC.setMediaActivitySettings({
          visibleIdleMs: visibleMinutes * 60000,
          hiddenPauseMs: hiddenMinutes * 60000,
        });
      }
      setStatus('已保存，新的计时从当前活动或下一次页面隐藏开始计算');
    });
  },
  
  setupControlButtons() {
    const pauseBtn = document.getElementById('pauseBtn');
    const disconnectBtn = document.getElementById('disconnectBtn');
    const scaleBtn = document.getElementById('scaleBtn');
    const fullscreenBtn = document.getElementById('fullscreenBtn');
    const exitFullscreenBtn = document.getElementById('exitFullscreenBtn');
    const fullscreenStatus = document.getElementById('fullscreenStatus');
    const fullscreenExitStatus = document.getElementById('fullscreenExitStatus');
    const fullscreenExitOverlay = document.getElementById('fullscreenExitOverlay');
    const statusBar = document.getElementById('statusBar');
    const chromeDocks = document.getElementById('chromeDocks');
    const video = document.getElementById('remoteVideo');
    const relayImage = document.getElementById('relayImage');
    const fullscreenTarget = document.documentElement;
    const fullscreenInertAdded = new Set();

    const scaleModes = ['contain', 'cover', 'fill'];
    const scaleLabels = ['自适应', '填充', '拉伸'];
    let scaleIndex = 0;

    if (pauseBtn) pauseBtn.addEventListener('click', () => {
      if (typeof WebRTC === 'undefined' || typeof WebRTC.setMediaActivityReason !== 'function') {
        return;
      }
      const snapshot = typeof WebRTC.getMediaActivitySnapshot === 'function'
        ? WebRTC.getMediaActivitySnapshot()
        : { reasons: [] };
      const manuallyPaused = snapshot.reasons?.includes('manual-pause');
      WebRTC.setMediaActivityReason('manual-pause', !manuallyPaused);
      pauseBtn.textContent = manuallyPaused ? '暂停' : '恢复';
    });

    if (disconnectBtn) disconnectBtn.addEventListener('click', () => {
      if (confirm('确定要断开桌面连接吗？这不会关闭共享控制台。')) {
        WebRTC.disconnect();
      }
    });

    if (scaleBtn) {
      scaleBtn.addEventListener('click', () => {
        scaleIndex = (scaleIndex + 1) % scaleModes.length;
        const mode = scaleModes[scaleIndex];
        [video, relayImage].forEach((el) => el?.classList.remove('scale-cover', 'scale-fill'));
        if (mode === 'cover') {
          [video, relayImage].forEach((el) => el?.classList.add('scale-cover'));
        } else if (mode === 'fill') {
          [video, relayImage].forEach((el) => el?.classList.add('scale-fill'));
        }
        scaleBtn.textContent = `缩放：${scaleLabels[scaleIndex]}`;
      });
    }

    const setFullscreenStatus = (message) => {
      if (fullscreenStatus) {
        fullscreenStatus.textContent = message;
        fullscreenStatus.hidden = !message;
      }
    };

    const setFullscreenExitStatus = (message) => {
      if (fullscreenExitStatus) {
        fullscreenExitStatus.textContent = message;
        fullscreenExitStatus.hidden = !message;
      }
    };

    const preserveEditingFocusOnPointerDown = (event) => {
      const active = document.activeElement;
      const isEditing = active?.isContentEditable === true
        || active?.matches?.('input,textarea,select,[contenteditable="true"]')
        || ['INPUT', 'TEXTAREA', 'SELECT'].includes(active?.tagName);
      if (isEditing) event.preventDefault?.();
    };

    const isDocumentFullscreen = () => document.fullscreenElement === document.documentElement;

    const hasInert = (element) => element?.inert === true || element?.hasAttribute?.('inert') === true;

    const setInert = (element, active) => {
      if (!element) return;
      if (active) {
        element.inert = true;
        element.setAttribute?.('inert', '');
        return;
      }
      element.inert = false;
      element.removeAttribute?.('inert');
    };

    const syncFullscreenInert = (isFullscreen) => {
      if (isFullscreen) {
        [statusBar, chromeDocks].filter(Boolean).forEach((element) => {
          if (!hasInert(element)) {
            fullscreenInertAdded.add(element);
            setInert(element, true);
          }
        });
        return;
      }
      fullscreenInertAdded.forEach((element) => setInert(element, false));
      fullscreenInertAdded.clear();
    };

    const syncFullscreenExit = (visible) => {
      if (!fullscreenExitOverlay) return;
      fullscreenExitOverlay.hidden = !visible;
      fullscreenExitOverlay.setAttribute?.('aria-hidden', String(!visible));
    };

    const exitFullscreen = async () => {
      if (typeof document.exitFullscreen !== 'function') {
        setFullscreenStatus('不支持全屏，可继续操作');
        setFullscreenExitStatus('不支持全屏，可继续操作');
        syncFullscreenExit(true);
        return false;
      }
      try {
        await document.exitFullscreen();
        return true;
      } catch (err) {
        setFullscreenStatus('不支持全屏，可继续操作');
        setFullscreenExitStatus('不支持全屏，可继续操作');
        syncFullscreenExit(true);
        return false;
      }
    };

    const consumeFullscreenOverlayEvent = (event) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      event.stopImmediatePropagation?.();
    };

    if (exitFullscreenBtn) {
      exitFullscreenBtn.addEventListener('pointerdown', (event) => {
        preserveEditingFocusOnPointerDown(event);
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
      });
      exitFullscreenBtn.addEventListener('click', (event) => {
        consumeFullscreenOverlayEvent(event);
        if (isDocumentFullscreen()) void exitFullscreen();
      });
    }

    const updateFullscreenState = () => {
      const isFullscreen = isDocumentFullscreen();
      if (fullscreenBtn) {
        // The ordinary control remains labelled “全屏”; the dedicated
        // document-level exit button is the only fullscreen exit action.
        fullscreenBtn.textContent = '全屏';
        fullscreenBtn.setAttribute?.('aria-pressed', String(isFullscreen));
      }
      document.body.classList.toggle('fullscreen-active', isFullscreen);
      syncFullscreenInert(isFullscreen);
      if (isFullscreen) {
        setFullscreenStatus('');
        setFullscreenExitStatus('');
        syncFullscreenExit(true);
      } else {
        syncFullscreenExit(false);
        setFullscreenExitStatus('');
      }
      if (typeof ChromeLayout !== 'undefined' && typeof ChromeLayout.setFullscreenActive === 'function') {
        ChromeLayout.setFullscreenActive(isFullscreen);
      } else if (typeof ChromeLayout !== 'undefined' && typeof ChromeLayout.recalculate === 'function') {
        ChromeLayout.recalculate();
      }
    };

    if (fullscreenBtn) {
      fullscreenBtn.addEventListener('pointerdown', preserveEditingFocusOnPointerDown);
      fullscreenBtn.addEventListener('click', async () => {
        try {
          if (isDocumentFullscreen()) {
            await exitFullscreen();
            return;
          }
          if (typeof fullscreenTarget?.requestFullscreen !== 'function') {
            setFullscreenStatus('不支持全屏，可继续操作');
            return;
          }
          await fullscreenTarget.requestFullscreen();
        } catch (err) {
          setFullscreenStatus('不支持全屏，可继续操作');
        }
      });

      document.addEventListener('fullscreenchange', updateFullscreenState);
      updateFullscreenState();
    }

    const toggleControlsBtn = document.getElementById('toggleControlsBtn');
    if (toggleControlsBtn) {
      toggleControlsBtn.addEventListener('click', () => {
        if (typeof ChromeLayout !== 'undefined' && typeof ChromeLayout.onToggleControlsClick === 'function') {
          ChromeLayout.onToggleControlsClick();
          return;
        }
        document.body.classList.toggle('controls-hidden');
        const hidden = document.body.classList.contains('controls-hidden');
        toggleControlsBtn.textContent = hidden ? '显示控件' : '隐藏控件';
      });
    }
  }
};

document.addEventListener('DOMContentLoaded', () => {
  UI.init();
});
