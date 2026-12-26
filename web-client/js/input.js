// Payload accounting only; JS object/native overhead is measured separately.
function createInputBudget({ maxEntries = 32, maxBytes = 131072 } = {}) {
  const entries = new Map();
  let pendingBytes = 0;
  return {
    reserve(id, bytes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 65536) return false;
      if (entries.has(id)) return entries.get(id) === bytes;
      if (entries.size >= maxEntries || pendingBytes + bytes > maxBytes) return false;
      entries.set(id, bytes); pendingBytes += bytes; return true;
    },
    release(id) {
      if (!entries.has(id)) return;
      pendingBytes -= entries.get(id); entries.delete(id);
    },
    snapshot() { return { pendingCount: entries.size, pendingBytes }; },
  };
}

function inputSerializedBytes(data) {
  let bytes = 0;
  for (const char of JSON.stringify(data)) {
    const code = char.codePointAt(0);
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

// Compare only the last DOM projection. All gate/recovery/draft derivation and
// same-value setActive side effects still run on every call.
function renderKeyboardUi(node, fields = {}, attributes = {}) {
  if (!node) return;
  for (const [key, value] of Object.entries(fields)) {
    if (node[key] !== value) node[key] = value;
  }
  for (const [key, value] of Object.entries(attributes)) {
    if (node.getAttribute?.(key) !== value) node.setAttribute?.(key, value);
  }
}

const MOBILE_SURFACE_ACK_TIMEOUT_MS = 3000;
const MOBILE_VIEWPORT_UNSUPPORTED_HINT = '可用空间不足，请收起系统键盘或旋转设备';
const INPUT_RECOVERY_TIMEOUT_MS = 3000;
// Wheel deltas can be combined before submission. Limit wheel admission to
// half the shared ledger so keys and safety releases still have headroom.
const WHEEL_PENDING_LIMIT = 16;
const WHEEL_PENDING_BYTE_LIMIT = 131072 - 8192;
const RECOVERY_RESET_REJECTION_STATUSES = new Set([
  'stale-lease', 'invalid-input', 'unsupported-code', 'execution-failed',
]);
const INPUT_DIAGNOSTIC_MEDIA_STATES = new Set(['active', 'suspended']);
const INPUT_DIAGNOSTIC_RUNTIME_PHASES = new Set(['active', 'suspending', 'suspended', 'resuming']);
const INPUT_DIAGNOSTIC_SURFACE_STATES = new Set(['settled', 'pending', 'uncertain']);
const INPUT_DIAGNOSTIC_RECOVERY_STATES = new Set(['idle', 'waiting', 'recovered', 'failed']);
const INPUT_DIAGNOSTIC_DRAFT_STATUSES = new Set(['idle', 'pending', 'composing', 'uncertain', 'blocked']);
const INPUT_DIAGNOSTIC_KEYBOARD_STATES = new Set([
  'INACTIVE', 'READY', 'BLOCKED', 'RESET_REQUIRED',
]);
const INPUT_DIAGNOSTIC_ADAPTERS = new Set(['dataChannel', 'socket']);
const INPUT_TRACE_FOCUS_KINDS = new Set([
  'desktop', 'mobile-text', 'local-editor', 'terminal', 'other',
]);
const INPUT_DIAGNOSTIC_ACK_STATUSES = new Set([
  'applied', 'duplicate', 'stale-lease', 'invalid-input', 'unsupported-code',
  'execution-failed', 'sequence-gap', 'resync-required', 'stale', 'reacquire-required',
]);
const INPUT_DIAGNOSTIC_REASONS = new Set([
  'no-active-control', 'inactive', 'viewport-unsupported', 'manual-disconnect', 'media-not-ready-for-attempt', 'media-gate',
  'surface-pending', 'surface-uncertain', 'mouse-reset-pending',
  'desktop-write-reacquire-required', 'draft-composing', 'draft-pending', 'draft-uncertain',
  'recovery-waiting', 'recovery-failed', 'keyboard-transport-blocked',
  'keyboard-transport-revoked', 'keyboard-transport-reacquire-required',
  'keyboard-reset-pending', 'keyboard-blocked', 'window-blur', 'visibility-hidden',
  'automatic-recovery', 'user-recovery', 'mouse-reset-send-failed', 'keyboard-reset-send-failed',
  'mouse-reset-retry-failed', 'attempt-changed',
  'lease-changed', 'control-lost', 'context-invalidated', 'reset', 'disconnect',
  'pointer-cancel', 'lost-pointer-capture', 'unbind', 'validate-reentry', 'map-reentry',
  'nested-reset', 'outer-reset', 'test-reset', 'reacquire-required', 'transport-change',
  'manual', 'input-recovery-timeout', 'down-ack-timeout', 'up-send-failed', 'mouse-reset',
  'keyboard-reset', 'recovery-timeout', 'lease-rebind', 'connection-attempt-changed',
  'datachannel-open', 'datachannel-close', 'datachannel-error', 'manual-pause',
  'page-hidden', 'resume', 'retry', 'blocked', 'revoked', 'ready', 'surface-ack-timeout',
  'lease-expired', 'unauthorized', 'wrong-attempt', 'dc-closed', 'input-capacity', 'input-recovery-capacity',
]);

function safeDiagnosticInteger(value, maximum = 0x7fffffff) {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, maximum) : 0;
}

function safeDiagnosticEnum(value, allowed, fallback = null) {
  return typeof value === 'string' && allowed.has(value) ? value : fallback;
}

function safeDiagnosticReason(value) {
  if (typeof value !== 'string') return null;
  if (INPUT_DIAGNOSTIC_REASONS.has(value)) return value;
  if (/^runtime-phase:(active|suspending|suspended|resuming)$/.test(value)
    && INPUT_DIAGNOSTIC_RUNTIME_PHASES.has(value.slice('runtime-phase:'.length))) {
    return `runtime-phase:${value.slice('runtime-phase:'.length)}`;
  }
  if (/^media-state:(active|suspended)$/.test(value)
    && INPUT_DIAGNOSTIC_MEDIA_STATES.has(value.slice('media-state:'.length))) {
    return `media-state:${value.slice('media-state:'.length)}`;
  }
  if (/^keyboard-reset-ack-(applied|duplicate|stale|late|rejected|execution-failed|invalid-input|unsupported-code|stale-lease)$/.test(value)) {
    return value;
  }
  if (/^mouse-reset-ack-(applied|duplicate|stale|late|rejected|execution-failed|invalid-input|unsupported-code|stale-lease)$/.test(value)) {
    return value;
  }
  return null;
}

function safeDiagnosticReasons(values, limit = 16) {
  if (!Array.isArray(values)) return [];
  const result = [];
  for (const value of values) {
    const safe = safeDiagnosticReason(value);
    if (safe && !result.includes(safe)) result.push(safe);
    if (result.length >= limit) break;
  }
  return result;
}

const Input = {
  socket: null,
  videoElement: null,
  isActive: false,
  // This is a derived viewport capability. It never owns lease or activity
  // state and therefore must not reset a local draft when the keyboard resizes.
  _viewportInputSupported: true,
  _listenersBound: false,
  keyboardMode: null,
  keyboardTransport: null,
  keyboardController: null,
  _desktopWriteSequence: 0,
  _desktopWritePending: new Map(),
  _unorderedTraceSends: new Map(),
  _desktopWriteTimer: null,
  _reliableAckRecoveryPending: false,
  // This is deliberately an object-identity capability, not a caller-supplied
  // input-id parameter.  Only the isolated lab driver uses it to reserve an
  // id before its Host-side one-use binding.  Normal sendInput never reads a
  // fourth argument and keeps generating its own id.
  _labPreparedInputs: new WeakMap(),
  _desktopWriteRecovery: null,
  mobileTextInputAdapter: null,
  _mobileTextTransportUnsubscribe: null,
  _mobileTextTransportOwner: null,
  _mobileTransportSnapshot: null,
  _mobileTextInputUiBound: false,
  _mobileTextInputToggleBound: false,
  _mobileTextInputModalBound: false,
  _inputRecoveryUiBound: false,
  _mobileActionButtonListeners: new WeakSet(),
  _mobileTextReturnFocus: null,
  _mobileResetPending: false,
  _mobileResetAckInFlight: false,
  // A DataChannel loss invalidates the remote input context even when no
  // lease is currently installed. This marker is owned by Input. It never
  // owns an ACK and never sends a reset without an active lease.
  _transportContextRecoveryPending: null,
  _preserveRecoveryDraft: false,
  _recoveryTimer: null,
  _recoveryAutoIdentity: null,
  _recoveryFailureCaptureCycle: null,
  // A recovery overlay may release the current lease before asking the user
  // to explicitly request a new one. Keep this small UI state local to Input
  // so fullscreen/hidden chrome still has a reachable request action without
  // silently taking control on the user's behalf.
  _recoveryControlReacquireRequired: false,
  _recoveryCycle: {
    state: 'idle',
    generation: 0,
    reason: null,
    source: null,
    mouseConfirmed: false,
    keyboardConfirmed: false,
    retryAvailable: false,
    leaseId: null,
    leaseEpoch: null,
    attemptId: null,
    mouseReset: null,
    keyboardReset: null,
    mouseRetryUsed: false,
    deadline: null,
  },
  _lastSurfaceGeometry: null,
  _surfaceGeometryByElement: new WeakMap(),
  activeControlLease: null,
  _suspendedControlLease: null,
  _signalingInputResumePending: false,
  lastKeyboardResetReason: null,
  modifierMask: 0,
  _pendingMouseMove: null,
  _mouseMoveScheduled: false,
  _pendingWheel: null,
  _wheelScheduled: false,
  _activePointerId: null,
  _activePointerElement: null,
  _pointerLifecycleGeneration: 0,
  _pressedMouseButtons: new Set(),
  _pendingMouseReset: false,
  _pendingMouseResetId: null,
  _mobileSurfaceState: 'settled',
  _mobileSurfaceGeneration: 0,
  _mobileSurfaceGesture: null,
  _mobileSurfaceTimer: null,
  _touchAdapters: new Map(),
  _lastTouchAdapter: null,
  _lastPointerCoords: null,
  _activePointerClickCount: 1,
  _geometryAbortedPointerId: null,
  _lastPointerClickAt: null,
  _lastPointerClickButton: null,
  _lastPointerClickClientX: null,
  _lastPointerClickClientY: null,
  _pointerDoubleClickWindowMs: 500,
  _pointerDoubleClickDistancePx: 6,
  _inputTraceContext: null,
  _inputTraceFallback: null,
  _lastActiveLifecycleObservation: null,

  init() {
    this.videoElement = document.getElementById('remoteVideo');
    if (!this.videoElement) return;
    this.socket = typeof WebRTC !== 'undefined' ? WebRTC.socket : null;
    this.initKeyboardController();
    this.bindTouchAdapter(this.videoElement);
    if (!this._listenersBound) {
      this.setupEventListeners();
      this.setupActionButtons();
      this.setupKeyboardMode();
      this.setupTextInput();
      this._listenersBound = true;
    }
  },

  _getInputBudget() {
    if (!this._inputBudget) this._inputBudget = createInputBudget();
    return this._inputBudget;
  },

  _deleteDesktopPending(inputId) {
    this._getInputBudget().release(inputId);
    this._desktopWritePending.delete(inputId);
  },

  _clearDesktopPending() {
    for (const inputId of this._desktopWritePending.keys()) this._getInputBudget().release(inputId);
    this._desktopWritePending.clear();
  },

  _retireDesktopWrites() {
    this._clearDesktopWriteTimer();
    for (const write of this._desktopWritePending.values()) write.retired = true;
  },

  _inputCapacityRejected(action = null) {
    // Recovery owns any release/reacquire. An unsent request never quarantines a DC.
    const lease = this.activeControlLease;
    this._onReliableAckTimeout({leaseId: lease?.leaseId, leaseEpoch: lease?.leaseEpoch,
      connectionAttemptId: this._currentConnectionAttemptId(), action, reason: 'input-capacity'});
  },

  initKeyboardController() {
    if (this.keyboardController) {
      this._subscribeMobileTextTransport();
      return this.keyboardController;
    }
    if (typeof KeyboardTransport === 'undefined' || typeof RemoteKeyboardController === 'undefined') return null;
    this.keyboardTransport = KeyboardTransport.create({
      inputBudget: this._getInputBudget(),
      sendDataChannel: (payload) => this.sendKeyboardDataChannel(payload),
      sendSocket: (payload) => this.sendKeyboardSocket(payload),
      getConnectionAttemptId: () => this._currentConnectionAttemptId(),
      getSocket: () => this._currentInputSocket(),
      getDataChannel: () => typeof WebRTC !== 'undefined' ? WebRTC.inputChannel : null,
      getResetAckDataChannel: () => this._getResetAckDataChannel(),
      onReliableAckTimeout: (record) => this._onReliableAckTimeout(record),
      onTransportReset: () => {
        if (!this.activeControlLease || this._recoveryCycle?.state === 'waiting') return;
        this._requireContextRecovery('transport-change');
        this._maybeAutoRecover('transport-change');
        this.updateKeyboardUI();
      },
    });
    this.keyboardController = RemoteKeyboardController.create({
      transport: this.keyboardTransport,
      mode: this.keyboardMode || this.detectDefaultKeyboardMode(),
      onStateChange: () => this.updateKeyboardUI(),
    });
    if (typeof WebRTC === 'undefined' || WebRTC.inputChannel?.readyState !== 'open') {
      this.keyboardTransport.markAdapterUnavailable('dataChannel');
    }
    this._subscribeMobileTextTransport();
    return this.keyboardController;
  },

  _subscribeMobileTextTransport() {
    const transport = this.keyboardTransport;
    if (!transport || typeof transport.subscribeState !== 'function') return;
    if (this._mobileTextTransportOwner === transport && this._mobileTextTransportUnsubscribe) return;
    this._mobileTextTransportUnsubscribe?.();
    this._mobileTextTransportUnsubscribe = null;
    this._mobileTextTransportOwner = transport;
    this._mobileTextTransportUnsubscribe = transport.subscribeState((snapshot) => {
      this._mobileTransportSnapshot = snapshot || null;
      const state = String(snapshot?.state || '').toLowerCase();
      if (this.mobileTextInputAdapter) {
        if (state === 'ready' && this._mobileResetAckInFlight) {
          this.updateMobileTextInputState(this.mobileTextInputAdapter.getSnapshot());
          return;
        }
        if (state === 'ready' && this._mobileResetPending) {
          this.mobileTextInputAdapter.onTransportState('reacquire-required');
          this.updateMobileTextInputState(this.mobileTextInputAdapter.getSnapshot());
          return;
        }
        if (state === 'ready' || state === 'blocked' || state === 'reacquire-required') {
          this.mobileTextInputAdapter.onTransportState(state);
        }
        this.updateMobileTextInputState(this.mobileTextInputAdapter.getSnapshot());
      }
    });
  },

  _syncMobileTextTransport() {
    const snapshot = this._mobileTransportSnapshot || this.keyboardTransport?.getSnapshot?.();
    if (!snapshot || !this.mobileTextInputAdapter) return;
    const state = String(snapshot.state || '').toLowerCase();
    if (state === 'ready' && this._mobileResetPending && !this._mobileResetAckInFlight) {
      this.mobileTextInputAdapter.onTransportState('reacquire-required');
    } else if (state === 'ready' || state === 'blocked' || state === 'reacquire-required' || state === 'revoked') {
      this.mobileTextInputAdapter.onTransportState(state);
    }
    this.updateMobileTextInputState(this.mobileTextInputAdapter.getSnapshot());
  },

  _requireContextRecovery(reason) {
    this._discardQueuedWheels();
    this._transportContextRecoveryPending = {
      reason,
      leaseEpoch: this.activeControlLease?.leaseEpoch ?? null,
      attemptId: this._currentConnectionAttemptId(),
    };
  },

  setKeyboardDataChannelAvailable(available, options = {}) {
    this.initKeyboardController();
    if (!this.keyboardTransport) return;
    const unavailableReason = ['datachannel-unavailable', 'input-ack-timeout', 'dc-stuck',
      'input-surface-ack-timeout'].includes(options?.reason)
      ? options.reason : 'datachannel-unavailable';
    if (!available) this._requireContextRecovery(unavailableReason);
    // A signaling outage temporarily parks the same lease. Defer transport
    // reset until the authenticated grant returns and Socket.IO can carry it.
    if (this._suspendedControlLease && !this.activeControlLease) return;
    if (available && typeof WebRTC !== 'undefined'
        && WebRTC.inputChannel && WebRTC._quarantinedInputChannel === WebRTC.inputChannel) {
      // A rebind/visibility notification is not proof that this same channel
      // recovered. It must not invalidate the already recovered Socket context.
      return;
    }
    this._recordInputTrace('lifecycle', {
      inputType: 'keyboard',
      action: available ? 'active' : 'inactive',
      state: available ? 'active' : 'inactive',
      reason: available ? 'datachannel-available' : 'datachannel-unavailable',
      accepted: available === true,
      source: 'lifecycle',
    });
    if (available) {
      this.keyboardTransport.markAdapterAvailable('dataChannel');
      this._maybeAutoRecover('datachannel-available');
    } else {
      this.mobileTextInputAdapter?.invalidateContext?.(unavailableReason);
      this.keyboardTransport.markAdapterUnavailable('dataChannel');
      // The transport may have emitted a keyboard reset above. Input claims
      // that pending record below instead of emitting a duplicate reset.
      this._maybeAutoRecover(unavailableReason);
    }
    this._syncMobileTextTransport();
    this.updateKeyboardUI();
  },

  sendKeyboardDataChannel(payload) {
    const traceResult = (accepted) => this._recordInputTrace('transport-send', {
      inputType: 'keyboard',
      action: this._traceKeyboardAction(payload?.action),
      phase: payload?.payload?.phase,
      transport: 'datachannel',
      accepted: accepted === true,
      inputIds: payload?.inputIds,
      seq: payload?.seq,
      leaseEpoch: payload?.leaseEpoch,
      connectionAttemptId: this._currentConnectionAttemptId(),
      reliable: true,
    });
    if (typeof WebRTC === 'undefined' || typeof WebRTC.sendInput !== 'function') {
      traceResult(false);
      return false;
    }
    let accepted;
    try {
      accepted = WebRTC.sendInput(payload);
    } catch (error) {
      traceResult(false);
      throw error;
    }
    traceResult(accepted);
    if (accepted) this.recordLatency(payload, 'datachannel');
    return accepted;
  },

  sendKeyboardSocket(payload) {
    const socket = (typeof WebRTC !== 'undefined' && WebRTC.socket) || this.socket;
    const traceResult = (accepted) => this._recordInputTrace('transport-send', {
      inputType: 'keyboard',
      action: this._traceKeyboardAction(payload?.action),
      phase: payload?.payload?.phase,
      transport: 'socket',
      accepted: accepted === true,
      inputIds: payload?.inputIds,
      seq: payload?.seq,
      leaseEpoch: payload?.leaseEpoch,
      connectionAttemptId: this._currentConnectionAttemptId(),
      reliable: true,
    });
    if (!socket || !socket.connected) {
      traceResult(false);
      return false;
    }
    try {
      socket.emit('input', payload);
    } catch (error) {
      traceResult(false);
      throw error;
    }
    try {
      const viewerClockMs = performance.now();
      if (typeof LatencyMonitor !== 'undefined' && typeof WebRTC !== 'undefined'
          && payload.leaseId === this.activeControlLease?.leaseId
          && payload.leaseEpoch === this.activeControlLease?.leaseEpoch) {
        LatencyMonitor.observeControlledSend?.({
          inputId: payload.inputIds?.length === 1 ? payload.inputIds[0] : null,
          leaseId: payload.leaseId, leaseEpoch: payload.leaseEpoch,
          inputType: payload.type, action: payload.action, seq: payload.seq ?? null,
        }, {
          viewerClockMs, scope: this.latencyScope(), streamId: WebRTC.currentFrameTraceIdentity().streamId,
          transport: 'socket', sendSource: socket, ackSource: socket, socketId: socket.id || null,
          pc: WebRTC.pc || null, live: WebRTC.captureControlledTransportSnapshot(),
        });
      }
    } catch (_) { /* Observation cannot change an accepted delivery. */ }
    traceResult(true);
    this.recordLatency(payload, 'socket');
    return true;
  },

  latencyScope() {
    return {
      connectionAttemptId: this._currentConnectionAttemptId(),
      generation: typeof WebRTC !== 'undefined' ? (WebRTC.connectionAttemptSequence || 0) : 0,
      leaseEpoch: this.activeControlLease?.leaseEpoch ?? 0,
    };
  },

  recordLatency(payload, transport) {
    if (typeof LatencyMonitor === 'undefined') return;
    try {
      const scope = this.latencyScope();
      LatencyMonitor.setScope?.(scope);
      const submittedAtMs = typeof performance !== 'undefined' ? performance.now() : 0;
      for (const inputId of payload?.inputIds || []) LatencyMonitor.recordInputSend?.(inputId, {
        scope, submittedAtMs, domAtMs: this._inputTraceContext?.domAtMs ?? null,
        inputType: payload.type, action: payload.action, transport,
      });
    } catch (_) { /* Observation cannot change an accepted delivery. */ }
  },

  onControlLeaseExpired() {
    if (!this.activeControlLease && !this._suspendedControlLease) return;
    // The old controller is being retired. Preserve only the local editor,
    // never a write, an ACK owner or a decision to replay pending text.
    this._preserveRecoveryDraft = true;
    this._requireContextRecovery('lease-expired');
    this._invalidateRecoveryIdentity('lease-changed');
    this.mobileTextInputAdapter?.invalidateContext?.('lease-changed');
  },

  cancelControlLeaseRecovery() {
    if (this._preserveUserReleaseDraft) {
      this._preserveRecoveryDraft = true;
      return;
    }
    if (!this._preserveRecoveryDraft) return;
    this._preserveRecoveryDraft = false;
    this._transportContextRecoveryPending = null;
    this._signalingInputResumePending = false;
    this._invalidateRecoveryIdentity('control-lost');
    if (!this.activeControlLease && !this._suspendedControlLease) {
      // A FREE snapshot already detached the editor from the previous lease.
      this.clearMobileTextInputDock();
      this.mobileTextInputAdapter?.reset('control-lost');
    }
  },

  suspendControlLease() {
    if (this._suspendedControlLease) return true;
    if (!this.activeControlLease) return false;
    // Preserve wire sequence ownership while closing all public input gates.
    // The server may reissue this exact lease during its reconnect grace window.
    this.setActive(false, { resetKeyboard: false, reason: 'signal-disconnect' });
    this.parkKeyboard('signal-disconnect');
    // setActive(false) can issue a final safety release on the surviving DC.
    // Its late ACK must not own a rebound lease, and its old deadline must
    // not force a second release. Retain reservations until a confirmed
    // replacement reset supersedes the entire suspended sequence prefix.
    this._retireDesktopWrites();
    this._preserveRecoveryDraft = true;
    this._requireContextRecovery('signal-disconnect');
    this._invalidateRecoveryIdentity('signal-disconnect');
    this._recoveryAutoIdentity = null;
    this._suspendedControlLease = this.activeControlLease;
    this.activeControlLease = null;
    this._signalingInputResumePending = true;
    this.keyboardController?.suspend?.();
    this.updateKeyboardUI();
    return true;
  },

  setControlLease(lease) {
    this.initKeyboardController();
    const nextLease = lease && typeof lease.leaseId === 'string' && Number.isInteger(lease.leaseEpoch)
      ? { leaseId: lease.leaseId, leaseEpoch: lease.leaseEpoch }
      : null;
    const suspendedLease = this._suspendedControlLease;
    const previousLease = this.activeControlLease || suspendedLease;
    const leaseChanged = previousLease?.leaseId !== nextLease?.leaseId
      || previousLease?.leaseEpoch !== nextLease?.leaseEpoch;
    if (suspendedLease && !leaseChanged) {
      this.keyboardTransport?.connectionScopeChanged?.({ rebind: true });
    }
    this._suspendedControlLease = null;
    if (leaseChanged) {
      this._signalingInputResumePending = false;
      if (!this._preserveRecoveryDraft || nextLease || this._recoveryCycle.state !== 'failed') {
        this._invalidateRecoveryIdentity('lease-changed');
      }
      this._recoveryAutoIdentity = null;
      // Reacquisition retains a local uncertain draft but invalidates its
      // remote context. Ordinary lease changes discard the previous editor.
      this._mobileResetPending = false;
      this._mobileResetAckInFlight = false;
      if (this._preserveRecoveryDraft) {
        if (!this._transportContextRecoveryPending) this._requireContextRecovery('lease-changed');
        this.mobileTextInputAdapter?.invalidateContext?.('lease-changed');
      } else {
        this.clearMobileTextInputDock();
        this.mobileTextInputAdapter?.reset('lease-changed');
      }
      this._resetMobileSurfaceContext();
      this._desktopWriteSequence = 0;
      this._clearDesktopPending();
      this._clearDesktopWriteTimer();
      this._reliableAckRecoveryPending = false;
      this._desktopWriteRecovery = null;
      this._discardQueuedWheels();
      this._pendingMouseMove = null;
      if (nextLease) {
        this._pendingMouseReset = false;
        this._pendingMouseResetId = null;
        this._touchAdapters.forEach((adapter) => adapter.rearm?.());
      }
    }
    this.activeControlLease = nextLease;
    if (nextLease && this._transportContextRecoveryPending) {
      // A pending transport incident survives lease rebinding, but its owner
      // must be migrated before the new cycle can claim its ACKs.
      this._transportContextRecoveryPending = {
        ...this._transportContextRecoveryPending,
        leaseEpoch: nextLease.leaseEpoch,
        attemptId: this._currentConnectionAttemptId(),
      };
    }
    if (typeof LatencyMonitor !== 'undefined') {
      try { LatencyMonitor.setScope?.(this.latencyScope()); } catch (_) {}
    }
    if (nextLease) this._recoveryControlReacquireRequired = false;
    if (leaseChanged) {
      this._recordInputTrace('lifecycle', {
        inputType: 'control',
        action: nextLease ? 'active' : 'inactive',
        state: nextLease ? 'active' : 'inactive',
        reason: 'lease-changed',
        accepted: Boolean(nextLease),
        source: 'lifecycle',
        leaseEpoch: nextLease?.leaseEpoch,
      });
    }
    if (this.keyboardController) this.keyboardController.setLease(lease || null);
    if (suspendedLease && nextLease) {
      this.setKeyboardDataChannelAvailable(
        typeof WebRTC !== 'undefined' && WebRTC.inputChannel?.readyState === 'open',
      );
    }
    if (!nextLease) this.mobileTextInputAdapter?.onTransportState('revoked');
    this.updateKeyboardUI();
    if (nextLease && this.keyboardTransport?.getSnapshot?.().state === 'reacquire-required') {
      this._recoveryControlReacquireRequired = true;
      return false;
    }
    if (nextLease) {
      this._preserveRecoveryDraft = false;
      this._maybeAutoRecover('lease-rebind');
    }
    return true;
  },

  acceptKeyboardAck(ack, source, options = {}) {
    let metadata = null;
    if (!options.deferTrace) {
      try { metadata = this.peekInputAckMetadata(ack, source); } catch (_) {}
    }
    if (source && !this.keyboardTransport?.ownsAckSource?.(ack, source)) {
      const result = { status: 'stale' };
      this._noteAckSourceMismatch('keyboard', ack, options.deferTrace ? options.traceMetadata : metadata);
      if (!options.deferTrace) this._recordInputAck('keyboard', ack, result, metadata);
      return result;
    }
    let result;
    try {
      result = this._acceptKeyboardAck(ack);
    } catch (error) {
      if (!Object.prototype.hasOwnProperty.call(ack || {}, 'inputType') || ack.inputType === 'keyboard') {
        if (!options.deferTrace) this._recordInputAck('keyboard', ack, { status: 'stale' }, metadata);
      }
      throw error;
    }
    if (!Object.prototype.hasOwnProperty.call(ack || {}, 'inputType') || ack.inputType === 'keyboard') {
      if (!options.deferTrace) this._recordInputAck('keyboard', ack, result, metadata);
    }
    return result;
  },

  _acceptKeyboardAck(ack) {
    if (!this.keyboardTransport || this._suspendedControlLease) return { status: 'stale' };
    const ownedResetPending = this._mobileResetPending;
    const pendingReset = this.keyboardTransport.getPendingReset?.();
    const currentAttempt = this._currentConnectionAttemptId();
    // Older Hosts omit the attempt. Always check the send-time owner and
    // reject an explicit mismatched attempt before changing either ledger.
    if (Object.prototype.hasOwnProperty.call(ack || {}, 'connectionAttemptId')
      && ack.connectionAttemptId !== currentAttempt) return { status: 'stale' };
    if (pendingReset && (pendingReset.connectionAttemptId !== currentAttempt
      || !this._recordSocketIsCurrent(pendingReset))) {
      return { status: 'stale' };
    }
    this._mobileResetAckInFlight = ownedResetPending;
    let result;
    try {
      result = this.keyboardTransport.acceptAck(ack);
    } finally {
      this._mobileResetAckInFlight = false;
    }
    const cycle = this._recoveryCycle;
    if (cycle?.state === 'waiting') {
      const ownedFailure = this._isOwnedResetRejectionAck(
        ack, pendingReset, 'keyboard', cycle.leaseEpoch, result,
      );
      if (ownedFailure) {
        this._markRecoveryFailure(`keyboard-reset-ack-${String(ack.status || 'rejected')}`);
      } else {
        this._handleRecoveryAck('keyboard', ack, result);
      }
    } else if (ownedResetPending && this._mobileResetPending) {
      const transportState = this.keyboardTransport.getSnapshot?.().state;
      const resetApplied = (result.status === 'applied' || result.status === 'duplicate')
        && pendingReset
        && (!Object.prototype.hasOwnProperty.call(ack || {}, 'inputType') || ack.inputType === 'keyboard')
        && Array.isArray(ack?.inputIds)
        && ack.inputIds.includes(pendingReset.inputId)
        && Number.isSafeInteger(ack?.appliedSeq)
        && ack.appliedSeq >= pendingReset.seq
        && transportState === 'ready';
      if (resetApplied) {
        this._mobileResetPending = false;
        this.mobileTextInputAdapter?.onTransportState('ready', { resetAcknowledged: true });
      } else if (transportState === 'reacquire-required' || transportState === 'revoked') {
        this._mobileResetPending = false;
        this.mobileTextInputAdapter?.onTransportState('reacquire-required');
      } else if (result.status === 'stale' || result.status === 'resync-required') {
        // A reset barrier that has not been positively acknowledged remains
        // fail-closed, even if a stale sequence or resync response arrives.
        this.mobileTextInputAdapter?.onTransportState('reacquire-required');
      }
    }
    this.modifierMask = Number.isInteger(ack?.modifierMask) ? ack.modifierMask : this.modifierMask;
    if (result.status === 'applied' || result.status === 'duplicate') this._schedulePendingWheel();
    this.mobileTextInputAdapter?.refreshDeliveryState();
    this.updateKeyboardUI();
    return result;
  },

  _clearMobileSurfaceTimer() {
    if (this._mobileSurfaceTimer !== null) clearTimeout(this._mobileSurfaceTimer);
    this._mobileSurfaceTimer = null;
  },

  _scheduleMobileSurfaceTimer() {
    this._clearMobileSurfaceTimer();
    const gesture = this._mobileSurfaceGesture;
    if (!gesture || this._mobileSurfaceState !== 'pending') return;
    const deadlines = [];
    if (!gesture.downAck && gesture.downId && Number.isFinite(gesture.downDeadline)) {
      deadlines.push({ edge: 'down', id: gesture.downId, deadline: gesture.downDeadline });
    }
    if (!gesture.upAck && gesture.upId && Number.isFinite(gesture.upDeadline)) {
      deadlines.push({ edge: 'up', id: gesture.upId, deadline: gesture.upDeadline });
    }
    if (!deadlines.length) return;
    deadlines.sort((left, right) => left.deadline - right.deadline);
    const { edge, id, deadline } = deadlines[0];
    const generation = gesture.generation;
    this._mobileSurfaceTimer = setTimeout(() => {
      this._mobileSurfaceTimer = null;
      const current = this._mobileSurfaceGesture;
      if (!current || this._mobileSurfaceState !== 'pending' || current.generation !== generation) return;
      if (edge === 'down' && current.downId === id && !current.downAck) {
        this._onReliableAckTimeout(this._desktopWritePending.get(id) || {});
      } else if (edge === 'up' && current.upId === id && !current.upAck) {
        this._onReliableAckTimeout(this._desktopWritePending.get(id) || {});
      } else {
        this._scheduleMobileSurfaceTimer();
      }
    }, Math.max(0, deadline - performance.now()));
  },

  _resetMobileSurfaceContext({ preserveUncertainty = false } = {}) {
    const previousState = this._mobileSurfaceState;
    const keepUncertain = preserveUncertainty
      && (previousState === 'uncertain' || previousState === 'pending');
    this._clearMobileSurfaceTimer();
    this._mobileSurfaceGeneration += 1;
    this._mobileSurfaceState = keepUncertain ? 'uncertain' : 'settled';
    this._mobileSurfaceGesture = null;
    if (preserveUncertainty && keepUncertain) {
      this.mobileTextInputAdapter?.onTransportState('reacquire-required');
    } else {
      this.mobileTextInputAdapter?.refreshDeliveryState();
    }
  },

  _currentConnectionAttemptId() {
    return typeof WebRTC !== 'undefined'
      ? (WebRTC.currentConnectionAttemptId || null)
      : null;
  },

  _traceKeyboardAction(action) {
    if (['key', 'text', 'batch', 'reset'].includes(action)) return action;
    if (action === 'keydown' || action === 'keyup' || action === 'down' || action === 'up') return 'key';
    return 'key';
  },

  _traceInputType(type) {
    if (type === 'keyboard') return 'keyboard';
    if (type === 'mouse') return 'pointer';
    if (type === 'command') return 'control';
    return 'text';
  },

  _traceVisibility() {
    return typeof document !== 'undefined' && document.hidden === true ? 'hidden' : 'visible';
  },

  _traceFocusKind(target = null) {
    const node = target || (typeof document !== 'undefined' ? document.activeElement : null);
    const id = typeof node?.id === 'string' ? node.id : '';
    if (id === 'mobileTextInput') return 'mobile-text';
    if (id === 'terminalComposer' || id === 'terminalInput' || id === 'terminalPanel') return 'terminal';
    try {
      if (node?.closest?.('#terminalPanel, .terminal-panel, [data-terminal-input]')) return 'terminal';
    } catch (_) {
      // A DOM shim may not implement selector matching; fall through safely.
    }
    if (id === 'remoteTextInput' || node?.isContentEditable === true) return 'local-editor';
    const tag = String(node?.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return 'local-editor';
    if (node === this.videoElement || id === 'remoteVideo' || id === 'relayImage' || tag === 'VIDEO') {
      return 'desktop';
    }
    return 'other';
  },

  _traceIdentity() {
    const epoch = Number.isSafeInteger(this.activeControlLease?.leaseEpoch)
      ? this.activeControlLease.leaseEpoch : null;
    return {
      connectionAttemptId: this._currentConnectionAttemptId(),
      leaseEpoch: epoch,
    };
  },

  _traceIncidentEligible(focusKind = this._inputTraceContext?.focusKind, options = {}) {
    const remoteOperation = options.remoteOperation === true;
    if (!remoteOperation && !['desktop', 'mobile-text'].includes(focusKind)
      || this._traceVisibility() !== 'visible'
      || this.isActive !== true
      || !this.activeControlLease) return false;
    const mobile = this.mobileTextInputAdapter?.getSnapshot?.() || {};
    if (mobile.composing === true || mobile.deliveryUncertain === true) return false;
    if (remoteOperation) return true;
    const gate = this.getEffectiveInputGate?.() || {};
    const allowSurfacePending = options.allowSurfacePending === true;
    const blockedReasons = (gate.blockedReasons || [])
      .filter((reason) => !['draft-composing', 'draft-pending', 'draft-uncertain'].includes(reason))
      .filter((reason) => !(allowSurfacePending && reason === 'surface-pending'));
    return gate.allowed === true || (gate.allowed === false
      && (gate.blockedReasons || []).length > 0 && blockedReasons.length === 0);
  },

  _traceCollector() {
    if (typeof Diagnostic !== 'undefined' && typeof Diagnostic.recordInputTrace === 'function') {
      return Diagnostic;
    }
    if (this._inputTraceFallback) return this._inputTraceFallback;
    if (typeof InputTrace === 'undefined' || typeof InputTrace.create !== 'function') return null;
    try {
      this._inputTraceFallback = InputTrace.create();
    } catch (_) {
      this._inputTraceFallback = null;
    }
    return this._inputTraceFallback;
  },

  _recordInputTrace(stage, meta = {}) {
    const collector = this._traceCollector();
    if (!collector) return null;
    const context = this._inputTraceContext || {};
    const identity = this._traceIdentity();
    this._pruneUnorderedTraceSends(identity);
    if (stage === 'transport-send' && meta.accepted === true && meta.reliable === false
      && ['move', 'wheel'].includes(meta.action)) {
      for (const id of (Array.isArray(meta.inputIds) ? meta.inputIds.slice(0, 64) : [])) {
        if (typeof id !== 'string' || id.length > 96) continue;
        this._unorderedTraceSends.set(id, {
          action: meta.action, transport: meta.transport, leaseEpoch: identity.leaseEpoch,
          socket: meta.transport === 'socket' ? this._currentInputSocket() : null,
          socketId: meta.transport === 'socket' ? (this._currentInputSocket()?.id || null) : null,
          dataChannel: meta.transport === 'datachannel' && typeof WebRTC !== 'undefined' ? WebRTC.inputChannel : null,
          connectionAttemptId: identity.connectionAttemptId, sentAt: Date.now(),
        });
      }
      while (this._unorderedTraceSends.size > 256) this._unorderedTraceSends.delete(this._unorderedTraceSends.keys().next().value);
    }
    const safe = {};
    const has = (key) => Object.prototype.hasOwnProperty.call(meta || {}, key);
    const value = (key, fallback = undefined) => (has(key) ? meta[key] : fallback);
    const inputType = value('inputType', context.inputType);
    const action = value('action', context.action);
    const phase = value('phase', context.phase);
    const eventId = has('eventId') ? meta.eventId
      : (stage === 'gate' || stage === 'transport-send' ? context.eventId : null);
    if (inputType !== undefined) safe.inputType = inputType;
    if (action !== undefined) safe.action = action;
    if (phase !== undefined) safe.phase = phase;
    if (eventId !== undefined && eventId !== null) safe.eventId = eventId;
    for (const key of [
      'transport', 'accepted', 'reason', 'status', 'seq', 'appliedSeq', 'clientRttMs',
      'focusKind', 'visibility', 'state', 'source', 'generation', 'gateAllowed',
      'surfaceState', 'recoveryState', 'pendingMouseReset', 'desktopWriteRecoveryState',
      'reliable', 'matchedReliablePending', 'late', 'ackTimeoutMs', 'unexpected',
      'receivingTransport', 'decision', 'cycleOwned', 'wireAccepted',
    ]) {
      if (has(key)) safe[key] = meta[key];
    }
    if (has('inputIds')) safe.inputIds = Array.isArray(meta.inputIds) ? meta.inputIds.slice(0, 64) : [];
    if (has('connectionAttemptId')) safe.connectionAttemptId = meta.connectionAttemptId;
    else if (identity.connectionAttemptId !== null) safe.connectionAttemptId = identity.connectionAttemptId;
    if (has('leaseEpoch')) safe.leaseEpoch = meta.leaseEpoch;
    else if (identity.leaseEpoch !== null) safe.leaseEpoch = identity.leaseEpoch;
    if (has('incidentEligible')) safe.incidentEligible = meta.incidentEligible === true;
    else safe.incidentEligible = context.incidentEligible === true;
    try {
      let result = null;
      if (typeof collector.recordInputTrace === 'function') result = collector.recordInputTrace(stage, safe);
      else if (typeof collector.record === 'function') result = collector.record(stage, safe);
      // Lifecycle/recovery/ACK callbacks are not DOM continuations. Drop the
      // event context after each one so a later callback cannot inherit an old
      // eventId, gate decision, or DOM phase.
      if (['ack', 'ack-timeout', 'lifecycle', 'recovery'].includes(stage)) {
        this._inputTraceContext = null;
      }
      return result;
    } catch (_) {
      // Diagnostics are strictly out-of-band from the input result.
      if (['ack', 'ack-timeout', 'lifecycle', 'recovery'].includes(stage)) {
        this._inputTraceContext = null;
      }
    }
    return null;
  },

  _beginInputTraceDom(inputType, action, phase, target = null, options = {}) {
    const focusKind = options.focusKind || this._traceFocusKind(target);
    const visibility = this._traceVisibility();
    const mobile = this.mobileTextInputAdapter?.getSnapshot?.() || {};
    const remoteOperation = options.remoteOperation === true;
    const eligible = options.incidentEligible !== false
      && (remoteOperation || ['desktop', 'mobile-text'].includes(focusKind))
      && visibility === 'visible'
      && this.isActive === true
      && Boolean(this.activeControlLease)
      && mobile.composing !== true
      && mobile.deliveryUncertain !== true
      && (options.refreshEligibility !== true
        ? true
        : this._traceIncidentEligible(focusKind, {
          allowSurfacePending: options.allowSurfacePending === true,
          remoteOperation,
        }));
    this._inputTraceContext = {
      eventId: null,
      domAtMs: typeof performance !== 'undefined' ? performance.now() : null,
      inputType,
      action,
      phase,
      focusKind,
      visibility,
      incidentEligible: eligible,
      ...(remoteOperation ? { remoteOperation: true } : {}),
    };
    const eventId = this._recordInputTrace('dom-received', {
      inputType, action, phase, focusKind, visibility,
      incidentEligible: eligible,
    });
    this._inputTraceContext.eventId = Number.isSafeInteger(eventId) ? eventId : null;
    return this._inputTraceContext.eventId;
  },

  _withInputTraceEvent(eventId, fn, options = {}) {
    if (typeof fn !== 'function') return false;
    const previous = this._inputTraceContext;
    const current = previous || {};
    const hasFocusKind = Object.prototype.hasOwnProperty.call(options, 'focusKind');
    const requestedFocusKind = hasFocusKind
      ? safeDiagnosticEnum(options.focusKind, INPUT_TRACE_FOCUS_KINDS) : null;
    const inheritedFocusKind = hasFocusKind
      ? null : safeDiagnosticEnum(current.focusKind, INPUT_TRACE_FOCUS_KINDS);
    const focusKind = requestedFocusKind || inheritedFocusKind;
    const remoteOperation = options.remoteOperation === true || current.remoteOperation === true;
    // A mobile adapter may add an observational wrapper around an already
    // attributed toolbar/modal action. Preserve that outer event id through
    // the nested null-id wrapper; ordinary null-id sends remain ineligible.
    const propagatedEventId = eventId === null && current.remoteOperation === true
      && Number.isSafeInteger(current.eventId) ? current.eventId : eventId;
    const hasIncidentEligibility = Object.prototype.hasOwnProperty.call(options, 'incidentEligible');
    const incidentEligible = hasIncidentEligibility
      ? options.incidentEligible === true
        || (eventId === null && current.remoteOperation === true && current.incidentEligible === true)
      : options.refreshEligibility === true
        ? this._traceIncidentEligible(focusKind, {
          allowSurfacePending: options.allowSurfacePending === true,
          remoteOperation,
        })
        : current.incidentEligible === true;
    const traceContext = {
      ...current,
      eventId: Number.isSafeInteger(propagatedEventId) ? propagatedEventId : null,
      incidentEligible,
      ...(remoteOperation ? { remoteOperation: true } : {}),
    };
    if (focusKind) traceContext.focusKind = focusKind;
    else delete traceContext.focusKind;
    this._inputTraceContext = traceContext;
    try {
      return fn();
    } finally {
      // Nested mobile/gesture dispatches restore their enclosing DOM scope.
      // The top-level listener opts into clearAfter so a later callback cannot
      // inherit an unrelated eventId or eligibility decision.
      this._inputTraceContext = options.clearAfter === true ? null : previous;
    }
  },

  _recordInputGate(inputType, action, gate, options = {}) {
    const allowed = gate?.allowed === true;
    const blockedReasons = Array.isArray(gate?.blockedReasons) ? gate.blockedReasons : [];
    const reason = allowed ? undefined : (blockedReasons[0] || options.reason || 'media-gate');
    const unexpected = options.unexpected === true || (!allowed
      && this._inputTraceContext?.incidentEligible === true
      && ['surface-uncertain', 'recovery-waiting', 'recovery-failed', 'desktop-write-reacquire-required']
        .some((candidate) => blockedReasons.includes(candidate)));
    const result = this._recordInputTrace('gate', {
      inputType, action, accepted: allowed, gateAllowed: allowed, reason,
      unexpected,
    });
    if (this._inputTraceContext) this._inputTraceContext.gateRecorded = true;
    return result;
  },

  _pruneUnorderedTraceSends(identity = this._traceIdentity()) {
    const now = Date.now();
    for (const [id, record] of this._unorderedTraceSends) {
      if (now - record.sentAt >= 10000 || now < record.sentAt
        || record.connectionAttemptId !== identity.connectionAttemptId
        || record.leaseEpoch !== identity.leaseEpoch) this._unorderedTraceSends.delete(id);
    }
  },

  peekInputAckMetadata(ack, source) {
    // Capture the actual reliable pending record before C deletes it. The
    // bounded unordered map is only an action hint, never reliable authority.
    const ids = Array.isArray(ack?.inputIds) ? ack.inputIds.slice(0, 64) : (ack?.inputId ? [ack.inputId] : []);
    const inputType = ack?.inputType;
    const mouse = inputType === 'mouse' || inputType === 'command' || inputType === undefined
      ? ids.map(id => this._desktopWritePending.get(id)).find(Boolean) : null;
    const keyboard = inputType === 'keyboard' || inputType === undefined
      ? this.keyboardTransport?.peekAckMetadata?.(ack) : null;
    // Capture the barrier before either consumer can finish it, replace it on
    // a sequence gap, or release the lease. Never call getPendingReset here:
    // it can expire a barrier and change the very decision being observed.
    const cycle = this._recoveryCycle;
    const reset = inputType === 'keyboard' ? cycle?.keyboardReset : cycle?.mouseReset;
    const cycleOwned = Boolean(cycle?.state === 'waiting' && this._sameRecoveryIdentity(cycle)
      && this._isOwnedResetEnvelope(ack, reset, inputType, cycle.leaseEpoch));
    const receivingTransport = source?.transport;
    const attempt = mouse?.connectionAttemptId || keyboard?.connectionAttemptId;
    let decision;
    if (ack?.schemaVersion === 2 && (!ids.length || !Number.isSafeInteger(ack.leaseEpoch))) decision = 'invalid-shape';
    else if (attempt && attempt !== this._currentConnectionAttemptId()) decision = 'old-attempt';
    else if (ack?.leaseEpoch != null && ack.leaseEpoch !== this.activeControlLease?.leaseEpoch) decision = 'lease-mismatch';
    else if (receivingTransport === 'socket' && source.socket !== this._currentInputSocket()) decision = 'old-socket';
    else if (cycleOwned && ['applied', 'duplicate'].includes(ack.status) && ack.appliedSeq < reset.seq) decision = 'sequence-invalid';
    const evidence = { receivingTransport, cycleOwned, decision };
    if (mouse || keyboard) return {
      ...evidence,
      inputType: mouse ? this._traceInputType(mouse.type) : 'keyboard',
      action: mouse?.action || keyboard?.action || 'ack',
      reliable: true, matchedReliablePending: true,
      connectionAttemptId: attempt,
    };
    const identity = this._traceIdentity();
    this._pruneUnorderedTraceSends(identity);
    const matches = ids.map(id => this._unorderedTraceSends.get(id));
    const hint = matches[0];
    if (inputType === 'mouse' && hint && matches.every(record => record && record.action === hint.action
        && record.transport === hint.transport)
      && ack?.leaseEpoch === identity.leaseEpoch
      && (!source || (source.transport === hint.transport && (source.transport === 'socket'
        ? hint.socket === source.socket && hint.socketId === (source.socket?.id || null)
        : hint.dataChannel === source.dataChannel)))) return {
      ...evidence, inputType: 'pointer', action: hint.action, reliable: false, matchedReliablePending: false,
      late: Date.now() - hint.sentAt >= 3000, connectionAttemptId: hint.connectionAttemptId,
    };
    return { ...evidence, inputType: this._traceInputType(inputType), action: 'ack', matchedReliablePending: false };
  },

  _noteAckSourceMismatch(consumer, ack, metadata) {
    // WebRTC dispatches a keyboard ACK to the mouse consumer first. Only the
    // matching consumer can classify a rejection, without changing its result.
    if (!metadata?.matchedReliablePending || (consumer === 'keyboard') !== (metadata.inputType === 'keyboard')) return;
    metadata.cycleOwned = false;
    metadata.decision ||= ack?.resetAckMirrorVersion === 1 ? 'mirror-not-authorized' : 'source-mismatch';
  },

  recordObservedInputAck(ack, result, metadata) {
    const inputType = ack?.inputType === 'keyboard' ? 'keyboard' : 'mouse';
    this._recordInputAck(inputType, ack, result, metadata);
  },

  _recordInputAck(inputType, ack, result, metadata = {}) {
    const inputIds = Array.isArray(ack?.inputIds)
      ? ack.inputIds : (ack?.inputId ? [ack.inputId] : []);
    const status = typeof ack?.status === 'string' ? ack.status : result?.status;
    const accepted = ['applied', 'duplicate'].includes(result?.status);
    const identity = this._traceIdentity();
    const statusDecision = {
      'stale-lease': 'lease-mismatch',
      'sequence-gap': 'sequence-invalid',
      'invalid-input': 'unknown-pending',
      'unsupported-code': 'unknown-pending',
      'reacquire-required': 'unknown-pending',
    }[status];
    const decision = accepted ? (result?.status === 'duplicate' ? 'duplicate' : 'accepted')
      : metadata?.decision || statusDecision || 'unknown-pending';
    this._recordInputTrace('ack', {
      eventId: null,
      inputType: metadata?.inputType || (ack?.inputType === 'command'
        ? 'control' : inputType === 'mouse' ? 'pointer' : 'keyboard'),
      action: metadata?.action || 'ack',
      reliable: metadata?.reliable,
      matchedReliablePending: metadata?.matchedReliablePending,
      late: metadata?.late,
      accepted,
      status,
      appliedSeq: ack?.appliedSeq,
      inputIds,
      leaseEpoch: ack?.leaseEpoch,
      connectionAttemptId: ack?.connectionAttemptId || metadata?.connectionAttemptId
        || identity.connectionAttemptId,
      receivingTransport: metadata?.receivingTransport,
      wireAccepted: typeof ack?.accepted === 'boolean' ? ack.accepted : undefined,
      decision,
      cycleOwned: metadata?.cycleOwned,
      incidentEligible: false,
    });
    inputIds.forEach(id => this._unorderedTraceSends.delete(id));
  },

  _recoveryIdentity() {
    const lease = this.activeControlLease;
    return {
      leaseId: lease?.leaseId || null,
      leaseEpoch: Number.isInteger(lease?.leaseEpoch) ? lease.leaseEpoch : null,
      attemptId: this._currentConnectionAttemptId(),
    };
  },

  _sameRecoveryIdentity(cycle = this._recoveryCycle) {
    const identity = this._recoveryIdentity();
    return Boolean(cycle
      && cycle.leaseId === identity.leaseId
      && cycle.leaseEpoch === identity.leaseEpoch
      && cycle.attemptId === identity.attemptId);
  },

  _recoveryIdentityKey() {
    const identity = this._recoveryIdentity();
    // This key is internal only; never expose it through diagnostic state.
    return `${identity.leaseId || ''}|${identity.leaseEpoch ?? ''}|${identity.attemptId || ''}`;
  },

  _clearRecoveryTimer() {
    if (this._recoveryTimer !== null) clearTimeout(this._recoveryTimer);
    this._recoveryTimer = null;
  },

  _resetRecoveryCycle(reason = null) {
    this._clearRecoveryTimer();
    this._recoveryCycle = {
      state: 'idle',
      generation: Number(this._recoveryCycle?.generation) || 0,
      reason,
      source: null,
      mouseConfirmed: false,
      keyboardConfirmed: false,
      retryAvailable: false,
      leaseId: null,
      leaseEpoch: null,
      attemptId: null,
      mouseReset: null,
      keyboardReset: null,
      mouseRetryUsed: false,
      deadline: null,
    };
  },

  _invalidateRecoveryIdentity(reason = 'identity-changed') {
    const cycle = this._recoveryCycle;
    if (!cycle || cycle.state === 'idle') return false;
    this._resetRecoveryCycle(reason);
    this.updateKeyboardUI();
    return true;
  },

  _recoverySnapshot() {
    const cycle = this._recoveryCycle || {};
    const pending = this._transportContextRecoveryPending;
    return {
      state: safeDiagnosticEnum(cycle.state, INPUT_DIAGNOSTIC_RECOVERY_STATES, 'idle'),
      generation: safeDiagnosticInteger(cycle.generation),
      reason: safeDiagnosticReason(cycle.reason),
      mouseConfirmed: cycle.mouseConfirmed === true,
      keyboardConfirmed: cycle.keyboardConfirmed === true,
      retryAvailable: cycle.retryAvailable === true,
      contextRecoveryRequired: Boolean(pending),
      pendingWithoutLease: Boolean(pending && !this.activeControlLease),
    };
  },

  _markRecoveryFailure(reason = 'recovery-failed') {
    const cycle = this._recoveryCycle;
    if (!cycle || cycle.state !== 'waiting') return false;
    this._clearRecoveryTimer();
    cycle.state = 'failed';
    cycle.reason = String(reason || 'recovery-failed');
    cycle.retryAvailable = true;
    this._mobileResetAckInFlight = false;
    const previousCapture = this._recoveryFailureCaptureCycle;
    this._recoveryFailureCaptureCycle = cycle;
    try {
      this._recordInputTrace('recovery', {
        inputType: 'control', action: 'recovery', state: 'failed',
        reason: cycle.reason, generation: cycle.generation, source: cycle.source || 'recovery',
      });
      this.updateKeyboardUI();
      // UI and diagnostic snapshots may expire the other reset barrier. Its
      // timeout must not release this cycle's lease during synchronous capture.
      try {
        if (this._sameRecoveryIdentity(cycle) && typeof Diagnostic !== 'undefined') {
          Diagnostic._handleInputTraceIncident?.('recovery-failed', this._traceIdentity());
        }
      } catch (_) { /* Diagnostics cannot change the control recovery result. */ }
    } finally {
      this._recoveryFailureCaptureCycle = previousCapture;
      if (typeof WebRTC !== 'undefined') WebRTC.requestControlRecovery?.(cycle.generation);
    }
    return true;
  },

  _recoveryNeedsReset() {
    const mobile = this.mobileTextInputAdapter?.getSnapshot?.() || {};
    const keyboard = this.keyboardController?.getSnapshot?.() || {};
    const transport = this.keyboardTransport?.getSnapshot?.() || {};
    const pendingReset = this.keyboardTransport?.getPendingReset?.();
    const currentAttempt = this._currentConnectionAttemptId();
    const transportState = String(transport.state || '').toLowerCase();
    const keyboardState = String(keyboard.state || '').toLowerCase();
    // Composition belongs to the local editor. Do not spend a recovery budget
    // while the IME is still composing; the next lifecycle/active callback can
    // retry after compositionend.
    if (mobile.composing) return false;

    const surfaceUncertain = this._mobileSurfaceState === 'uncertain';
    const keyboardBarrierWaiting = transportState === 'blocked'
      && this._mobileResetPending
      && pendingReset?.connectionAttemptId === currentAttempt;
    const staleKeyboardBarrier = Boolean(
      pendingReset && pendingReset.connectionAttemptId !== currentAttempt,
    );
    const contextNeedsRecovery = !keyboardBarrierWaiting && Boolean(
      this.mobileTextInputAdapter?.needsContextRecovery?.()
      || (mobile.deliveryUncertain && !mobile.hasPending),
    );
    const transportNeedsRecovery = ['reacquire-required', 'revoked'].includes(transportState);
    const controllerNeedsRecovery = ['reset_required', 'reacquire-required', 'revoked']
      .includes(keyboardState) && !keyboardBarrierWaiting;

    // Ordinary surface ACKs, pending drafts, and an owned keyboard reset ACK
    // already in flight are not failures. Only uncertainty or a failed/expired
    // transport state can start a bounded dual-reset cycle.
    return this._reliableAckRecoveryPending
      || this._signalingInputResumePending
      || Boolean(this._transportContextRecoveryPending)
      || surfaceUncertain
      || this._pendingMouseReset
      || this._desktopWriteRecovery?.state === 'reacquire-required'
      || (contextNeedsRecovery && !mobile.hasPending)
      || transportNeedsRecovery
      || staleKeyboardBarrier
      || controllerNeedsRecovery;
  },

  _canAutoRecover() {
    if (!this.activeControlLease || !this.isActive) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof WebRTC !== 'undefined' && typeof WebRTC.canEnableDesktopInput === 'function'
      && !WebRTC.canEnableDesktopInput()) return false;
    return true;
  },

  _isOwnedResetAck(ack, reset, inputType, leaseEpoch) {
    return Boolean(this._isOwnedResetEnvelope(ack, reset, inputType, leaseEpoch)
      && ['applied', 'duplicate'].includes(ack.status)
      && ack.appliedSeq >= reset.seq);
  },

  _isOwnedResetEnvelope(ack, reset, inputType, leaseEpoch) {
    const resetAttemptId = reset?.attemptId ?? reset?.connectionAttemptId ?? null;
    return Boolean(reset && ack?.schemaVersion === 2
      && ack.inputType === inputType
      && ack.leaseEpoch === leaseEpoch
      && reset.leaseEpoch === leaseEpoch
      && resetAttemptId === this._currentConnectionAttemptId()
      && (!Object.prototype.hasOwnProperty.call(ack, 'connectionAttemptId')
        || ack.connectionAttemptId === resetAttemptId)
      && this._recordSocketIsCurrent(reset)
      && Array.isArray(ack.inputIds)
      && ack.inputIds.length === 1 && ack.inputIds[0] === reset.inputId
      && Number.isSafeInteger(ack.appliedSeq));
  },

  _isOwnedResetRejectionEnvelope(ack, reset, inputType, leaseEpoch) {
    return Boolean(this._isOwnedResetEnvelope(ack, reset, inputType, leaseEpoch)
      && RECOVERY_RESET_REJECTION_STATUSES.has(ack.status)
      // A rejection ACK is authoritative only for a prefix the same reset
      // could have advanced to. It may skip unconfirmed writes, but a later
      // prefix could belong to another write generation.
      && ack.appliedSeq >= 0
      && ack.appliedSeq <= reset.seq);
  },

  _isOwnedResetRejectionAck(ack, reset, inputType, leaseEpoch, transportResult) {
    if (!this._isOwnedResetRejectionEnvelope(ack, reset, inputType, leaseEpoch)) return false;
    if (inputType === 'keyboard') {
      return transportResult?.status === 'reacquire-required';
    }
    if (ack.status === 'execution-failed') {
      return ['execution-failed', 'reacquire-required'].includes(transportResult?.status);
    }
    return transportResult?.status === 'reacquire-required';
  },

  _captureMouseReset(inputId) {
    if (!inputId || !this.activeControlLease) return null;
    const record = this._desktopWritePending.get(inputId);
    if (!record || record.retired || record.type !== 'mouse' || record.action !== 'reset') return null;
    if (record.leaseId !== this.activeControlLease.leaseId
      || record.leaseEpoch !== this.activeControlLease.leaseEpoch) return null;
    if (record.connectionAttemptId !== this._currentConnectionAttemptId()
      || !this._recordSocketIsCurrent(record)) return null;
    return {
      inputId: record.inputId,
      seq: record.seq,
      leaseEpoch: record.leaseEpoch,
      attemptId: record.connectionAttemptId,
      socket: record.socket, socketId: record.socketId,
    };
  },

  _captureKeyboardReset() {
    const reset = this.keyboardTransport?.getPendingReset?.();
    if (!reset || !this.activeControlLease) return null;
    if (reset.leaseEpoch !== this.activeControlLease.leaseEpoch) return null;
    if (reset.connectionAttemptId !== this._currentConnectionAttemptId()
      || !this._recordSocketIsCurrent(reset)) return null;
    return {
      inputId: reset.inputId,
      seq: reset.seq,
      leaseEpoch: reset.leaseEpoch,
      attemptId: reset.connectionAttemptId,
      socket: reset.socket, socketId: reset.socketId,
    };
  },

  _finishRecoveryIfReady() {
    const cycle = this._recoveryCycle;
    if (!cycle || cycle.state !== 'waiting'
      || !cycle.mouseConfirmed || !cycle.keyboardConfirmed
      || !this._sameRecoveryIdentity(cycle)) return false;

    this._clearRecoveryTimer();
    this._pendingMouseReset = false;
    this._pendingMouseResetId = null;
    this._signalingInputResumePending = false;
    // Touch frames can still arrive while the two barriers are outstanding.
    this._discardQueuedWheels();
    this._touchAdapters.forEach((adapter) => adapter.rearm?.());
    this._mobileSurfaceState = 'settled';
    this._mobileSurfaceGesture = null;
    this._clearMobileSurfaceTimer();
    if (cycle.mouseReset?.inputId) {
      this._deleteDesktopPending(cycle.mouseReset.inputId);
      for (const [inputId, write] of this._desktopWritePending) {
        if (write.retired && write.leaseId === cycle.leaseId && write.leaseEpoch === cycle.leaseEpoch
          && write.seq <= cycle.mouseReset.seq) this._deleteDesktopPending(inputId);
      }
    }
    cycle.state = 'recovered';
    cycle.reason = null;
    cycle.retryAvailable = false;
    // A successful cycle closes this incident. A later blur or DataChannel
    // failure in the same lease/attempt is a new generation with fresh budget.
    this._recoveryAutoIdentity = null;
    this._reliableAckRecoveryPending = false;
    this._mobileResetPending = false;
    this._mobileResetAckInFlight = false;
    // The transport ready edge is suppressed while the keyboard reset belongs
    // to this dual-reset cycle. Re-emit it only after both owners are confirmed;
    // empty-context confirmation stays separate so a pending/composing draft
    // remains uncertain instead of inheriting reset acknowledgement.
    this.mobileTextInputAdapter?.onTransportState('ready');
    this.mobileTextInputAdapter?.confirmEmptyContextRecovery?.();
    if (this._transportContextRecoveryPending
      && (this._transportContextRecoveryPending.leaseEpoch === null
        || this._transportContextRecoveryPending.leaseEpoch === cycle.leaseEpoch)
      && this._transportContextRecoveryPending.attemptId === cycle.attemptId) {
      this._transportContextRecoveryPending = null;
    }
    this._recordInputTrace('recovery', {
      inputType: 'control', action: 'recovery', state: 'recovered',
      reason: 'restore', generation: cycle.generation, source: cycle.source || 'recovery',
    });
    if (typeof WebRTC !== 'undefined') WebRTC.onInputRecoveryConfirmed?.(cycle);
    this.updateKeyboardUI();
    return true;
  },

  _handleRecoverySequenceGap(ack) {
    const cycle = this._recoveryCycle;
    const reset = cycle?.mouseReset;
    if (!cycle || cycle.state !== 'waiting' || cycle.mouseConfirmed || !reset
      || !this._sameRecoveryIdentity(cycle)
      || ack?.schemaVersion !== 2 || ack?.inputType !== 'mouse'
      || ack?.leaseEpoch !== reset.leaseEpoch
      || !Array.isArray(ack?.inputIds) || !ack.inputIds.includes(reset.inputId)
      || ack?.status !== 'sequence-gap'
      || !Number.isSafeInteger(ack?.appliedSeq)
      || ack.appliedSeq < 0 || ack.appliedSeq > this._desktopWriteSequence
      || cycle.mouseRetryUsed) return false;

    cycle.mouseRetryUsed = true;
    this._desktopWriteSequence = ack.appliedSeq;
    this._desktopWritePending.forEach((record, inputId) => {
      if (record.seq > ack.appliedSeq) this._deleteDesktopPending(inputId);
    });
    const newId = this.sendInput('mouse', 'reset', { reason: 'sequence-gap' });
    const newReset = this._captureMouseReset(newId);
    if (!newReset) {
      this._markRecoveryFailure('mouse-reset-retry-failed');
      return false;
    }
    cycle.mouseReset = newReset;
    this._pendingMouseReset = true;
    this._pendingMouseResetId = newId;
    this.updateKeyboardUI();
    return true;
  },

  _handleRecoveryAck(inputType, ack, transportResult) {
    const cycle = this._recoveryCycle;
    if (!cycle || cycle.state !== 'waiting' || !this._sameRecoveryIdentity(cycle)) return false;
    const reset = inputType === 'mouse' ? cycle.mouseReset : cycle.keyboardReset;
    if (!this._isOwnedResetAck(ack, reset, inputType, cycle.leaseEpoch)
      || !['applied', 'duplicate'].includes(transportResult?.status)) return false;
    if (inputType === 'mouse') cycle.mouseConfirmed = true;
    else cycle.keyboardConfirmed = true;
    this._finishRecoveryIfReady();
    return true;
  },

  requestInputRecovery({ source, reason = null } = {}) {
    if (source !== 'auto' && source !== 'user') return false;
    if (!this.activeControlLease) return false;
    const current = this._recoveryCycle;
    if (this._recoveryControlReacquireRequired
      || (current?.controlRejected && current.state === 'failed' && this._sameRecoveryIdentity(current))) {
      // Signal refused this pair before Host execution. Retrying it on the
      // same lease could re-adopt the refused keyboard barrier.
      return source === 'user' && typeof WebRTC !== 'undefined'
        && WebRTC.requestControlRecovery?.(current.generation, { userRetry: true }) === true;
    }
    if (!this._recoveryNeedsReset()) return false;
    if (current?.state === 'waiting') {
      // A user retry arriving after the transport seam already started the
      // owned cycle is idempotent. It must not emit a second pair of resets,
      // while callers still get a successful request result for that cycle.
      return source === 'user'
        && ['datachannel-unavailable', 'test-selected-channel'].includes(
          this._transportContextRecoveryPending?.reason,
        );
    }
    if (source === 'auto' && this._recoveryAutoIdentity === this._recoveryIdentityKey()) return false;
    if (source === 'auto' && !this._canAutoRecover()) return false;
    // Mark the current lease/attempt as having spent its automatic budget for
    // this incident even when a user started the cycle. A later active/visible
    // callback must not launch a second automatic cycle after timeout; an
    // explicit user retry remains allowed below.
    this._recoveryAutoIdentity = this._recoveryIdentityKey();
    this._discardQueuedWheels();

    this._clearRecoveryTimer();
    const identity = this._recoveryIdentity();
    const generation = (Number(current?.generation) || 0) + 1;
    this._recoveryCycle = {
      state: 'waiting',
      generation,
      reason: source === 'auto' ? 'automatic-recovery' : 'user-recovery',
      triggerReason: typeof reason === 'string' ? reason : null,
      source,
      mouseConfirmed: false,
      keyboardConfirmed: false,
      retryAvailable: false,
      leaseId: identity.leaseId,
      leaseEpoch: identity.leaseEpoch,
      attemptId: identity.attemptId,
      mouseReset: null,
      keyboardReset: null,
      mouseRetryUsed: false,
      deadline: Date.now() + INPUT_RECOVERY_TIMEOUT_MS,
    };
    this._recordInputTrace('recovery', {
      inputType: 'control', action: 'recovery', state: 'waiting',
      reason: reason === 'input-capacity' ? reason : this._recoveryCycle.reason,
      generation, source,
    });

    // Claim a reset already in flight (for example the reset emitted while a
    // pointer was parked); otherwise emit one fresh barrier for this cycle.
    const wireResetReason = source === 'auto' ? 'transport-change' : 'manual';
    const existingMouse = current?.state === 'failed' ? null : (this._pendingMouseResetId
      ? this._captureMouseReset(this._pendingMouseResetId) : null);
    const mouseId = existingMouse?.inputId
      || this.sendInput('mouse', 'reset', { reason: wireResetReason });
    // Synchronous capacity rejection can already have released the lease.
    if (this._recoveryCycle.state !== 'waiting' || this._recoveryCycle.generation !== generation) return false;
    this._recoveryCycle.mouseReset = existingMouse || this._captureMouseReset(mouseId);
    if (this._recoveryCycle.mouseReset) {
      this._pendingMouseReset = true;
      this._pendingMouseResetId = this._recoveryCycle.mouseReset.inputId;
    }

    // Claim a transport-owned reset already pending on the current socket.
    // Calling controller.reset again here would create a second keyboard
    // barrier and leave the first ACK without a recovery owner.
    const existingKeyboard = current?.state === 'failed' ? null : this._captureKeyboardReset();
    const keyboardAccepted = Boolean(existingKeyboard
      || this.keyboardController?.reset?.(wireResetReason));
    if (this._recoveryCycle.state !== 'waiting' || this._recoveryCycle.generation !== generation) return false;
    this._recoveryCycle.keyboardReset = existingKeyboard || (keyboardAccepted
      ? this._captureKeyboardReset() : null);
    this._mobileResetPending = Boolean(this._recoveryCycle.keyboardReset);
    if (!this._recoveryCycle.mouseReset) {
      this._markRecoveryFailure('mouse-reset-send-failed');
      return false;
    }
    if (!this._recoveryCycle.keyboardReset) {
      this._markRecoveryFailure('keyboard-reset-send-failed');
      return false;
    }

    const generationAtStart = generation;
    this._recoveryTimer = setTimeout(() => {
      if (this._recoveryCycle?.state === 'waiting'
        && this._recoveryCycle.generation === generationAtStart) {
        this._markRecoveryFailure('recovery-timeout');
      }
    }, INPUT_RECOVERY_TIMEOUT_MS);
    this.updateKeyboardUI();
    return true;
  },

  _maybeAutoRecover(reason = 'lifecycle') {
    if (!this._recoveryNeedsReset()) return false;
    return this.requestInputRecovery({ source: 'auto', reason });
  },

  onConnectionAttemptChanged(attemptId = null) {
    this._discardQueuedWheels();
    this._retireDesktopWrites();
    const keyboardPending = this.keyboardTransport?.connectionScopeChanged?.();
    if (keyboardPending || this._desktopWritePending.size) this._reliableAckRecoveryPending = true;
    const currentAttempt = attemptId || null;
    if (this._transportContextRecoveryPending) {
      this._transportContextRecoveryPending = {
        ...this._transportContextRecoveryPending,
        attemptId: currentAttempt,
        leaseEpoch: Number.isInteger(this.activeControlLease?.leaseEpoch)
          ? this.activeControlLease.leaseEpoch : this._transportContextRecoveryPending.leaseEpoch,
      };
    }
    if (this._recoveryCycle?.state !== 'waiting'
      || this._recoveryCycle.attemptId === currentAttempt) return false;
    this._invalidateRecoveryIdentity('attempt-changed');
    this._recoveryAutoIdentity = null;
    this._recordInputTrace('lifecycle', {
      inputType: 'control', action: 'active', state: 'active',
      reason: 'attempt-changed', source: 'lifecycle',
    });
    return true;
  },

  _currentInputSocket() {
    return (typeof WebRTC !== 'undefined' && WebRTC.socket) || this.socket || null;
  },

  _getResetAckDataChannel() {
    // Optional ACK source only: requests keep their existing Socket path.
    try {
      if (typeof WebRTC === 'undefined' || WebRTC.pc?.connectionState !== 'connected') return null;
      const channel = WebRTC.inputChannel;
      if (channel?.readyState !== 'open' || channel === WebRTC._quarantinedInputChannel
        || !WebRTC.ownsDataChannelOwner?.(WebRTC._inputChannelOwner, channel)) return null;
      return channel;
    } catch (_) { return null; }
  },

  _ownsResetAckMirrorSource(ack, record, source) {
    return Boolean(source?.transport === 'datachannel' && record?.transport === 'socket'
      && record.type === 'mouse' && record.action === 'reset'
      && typeof KeyboardTransport !== 'undefined'
      && KeyboardTransport.isResetAckMirror?.(ack, 'mouse', record.inputId)
      && ack.leaseEpoch === record.leaseEpoch && ack.appliedSeq === record.seq
      && record.leaseId === this.activeControlLease?.leaseId
      && record.leaseEpoch === this.activeControlLease?.leaseEpoch
      && record.connectionAttemptId === this._currentConnectionAttemptId()
      && record.socket != null && typeof record.socketId === 'string' && record.socketId.length > 0
      && this._recordSocketIsCurrent(record)
      && record.resetAckDataChannel != null
      && record.resetAckDataChannel === source.dataChannel
      && this._getResetAckDataChannel() === source.dataChannel);
  },

  _recordSocketIsCurrent(record) {
    const socket = this._currentInputSocket();
    return record?.socket === socket && record?.socketId === (socket?.id || null);
  },

  _clearDesktopWriteTimer() {
    if (this._desktopWriteTimer !== null) clearTimeout(this._desktopWriteTimer);
    this._desktopWriteTimer = null;
  },

  _scheduleDesktopWriteDeadline() {
    this._clearDesktopWriteTimer();
    const record = [...this._desktopWritePending.values()].find(write => !write.retired);
    if (!record || record.timedOut) return;
    this._desktopWriteTimer = setTimeout(() => {
      this._desktopWriteTimer = null;
      const lease = this.activeControlLease || this._suspendedControlLease;
      if (record.retired || this._desktopWritePending.get(record.inputId) !== record
        || record.leaseId !== lease?.leaseId || record.leaseEpoch !== lease?.leaseEpoch
        || record.connectionAttemptId !== this._currentConnectionAttemptId()) return;
      record.timedOut = true;
      this._onReliableAckTimeout(record);
    }, Math.max(0, record.sentAt + INPUT_RECOVERY_TIMEOUT_MS - performance.now()));
    this._desktopWriteTimer?.unref?.();
  },

  _onReliableAckTimeout(record) {
    const lease = this.activeControlLease || this._suspendedControlLease;
    if (record.leaseId !== lease?.leaseId || record.leaseEpoch !== lease?.leaseEpoch
      || record.connectionAttemptId !== this._currentConnectionAttemptId()) return;
    this._reliableAckRecoveryPending = true;
    const capacity = record.reason === 'input-capacity';
    if (record.reset || record.action === 'reset') {
      this._desktopWriteRecovery = { state: 'reacquire-required', status: capacity ? 'input-capacity' : 'ack-timeout' };
      if (this._recoveryFailureCaptureCycle === this._recoveryCycle
        && this._sameRecoveryIdentity(this._recoveryFailureCaptureCycle)) return;
      if (!this._markRecoveryFailure(capacity ? 'input-capacity' : 'recovery-timeout') && this.activeControlLease
        && typeof WebRTC !== 'undefined') WebRTC.requestControlRecovery?.(this._recoveryCycle.generation);
      return;
    }
    if ((record.adapter === 'dataChannel' || record.transport === 'datachannel')
      && typeof WebRTC !== 'undefined') {
      WebRTC.quarantineReliableInputChannel?.('input-ack-timeout', record.dataChannel);
    }
    if (this._mobileSurfaceState === 'pending') this._markMobileSurfaceUncertain('surface-ack-timeout');
    this._maybeAutoRecover(capacity ? 'input-capacity' : 'input-ack-timeout');
  },

  _markMobileSurfaceUncertain(_reason) {
    const timedOutId = _reason === 'down-ack-timeout' ? this._mobileSurfaceGesture?.downId
      : _reason === 'up-ack-timeout' ? this._mobileSurfaceGesture?.upId : null;
    const timedOutWrite = timedOutId && this._desktopWritePending.get(timedOutId);
    this._clearMobileSurfaceTimer();
    this._mobileSurfaceGeneration += 1;
    this._mobileSurfaceState = 'uncertain';
    this._mobileSurfaceGesture = null;
    if (timedOutWrite?.transport === 'datachannel' && typeof WebRTC !== 'undefined') {
      WebRTC.quarantineReliableInputChannel?.(_reason, timedOutWrite.dataChannel);
    }
    this.mobileTextInputAdapter?.onTransportState('reacquire-required');
    this._recordInputTrace('recovery', {
      inputType: 'pointer', action: 'recovery', state: 'uncertain',
      reason: _reason, source: 'recovery',
    });
    this.updateMobileTextInputState(this.mobileTextInputAdapter?.getSnapshot());
  },

  _beginMobileSurfaceGesture(inputId) {
    if (!inputId || !this.activeControlLease) return false;
    this._clearMobileSurfaceTimer();
    const generation = this._mobileSurfaceGeneration + 1;
    this._mobileSurfaceGeneration = generation;
    this._mobileSurfaceState = 'pending';
    const record = this._desktopWritePending.get(inputId);
    this._mobileSurfaceGesture = {
      generation,
      leaseId: this.activeControlLease.leaseId,
      leaseEpoch: this.activeControlLease.leaseEpoch,
      downId: inputId,
      downSeq: Number.isSafeInteger(record?.seq) ? record.seq : null,
      downDeadline: performance.now() + MOBILE_SURFACE_ACK_TIMEOUT_MS,
      downAck: false,
      upId: null,
      upSeq: null,
      upDeadline: null,
      upAck: false,
      ended: false,
    };
    if (record) record.surfaceGeneration = generation;
    this._scheduleMobileSurfaceTimer();
    this.mobileTextInputAdapter?.refreshDeliveryState();
    return true;
  },

  _markMobileSurfaceGestureEnded(inputId) {
    const gesture = this._mobileSurfaceGesture;
    if (!gesture || this._mobileSurfaceState !== 'pending' || !inputId) return false;
    gesture.upId = inputId;
    const record = this._desktopWritePending.get(inputId);
    gesture.upSeq = Number.isSafeInteger(record?.seq) ? record.seq : null;
    gesture.upDeadline = performance.now() + MOBILE_SURFACE_ACK_TIMEOUT_MS;
    gesture.ended = true;
    if (record) record.surfaceGeneration = gesture.generation;
    this._scheduleMobileSurfaceTimer();
    this._settleMobileSurfaceGestureIfReady();
    return true;
  },

  _settleMobileSurfaceGestureIfReady() {
    const gesture = this._mobileSurfaceGesture;
    if (!gesture || !gesture.ended || !gesture.downAck || !gesture.upAck) return false;
    this._clearMobileSurfaceTimer();
    this._mobileSurfaceState = 'settled';
    this._mobileSurfaceGesture = null;
    this.mobileTextInputAdapter?.refreshDeliveryState();
    this.updateMobileTextInputState(this.mobileTextInputAdapter?.getSnapshot());
    return true;
  },

  _handleMobileSurfaceAck(ack) {
    if (!this._mobileSurfaceGesture) return;
    if (Object.prototype.hasOwnProperty.call(ack || {}, 'inputType')
      && ack.inputType !== 'mouse') return;
    const gesture = this._mobileSurfaceGesture;
    if (ack?.leaseEpoch !== gesture.leaseEpoch
      || (ack?.leaseId !== undefined && ack.leaseId !== gesture.leaseId)
      || this.activeControlLease?.leaseId !== gesture.leaseId
      || this.activeControlLease?.leaseEpoch !== gesture.leaseEpoch) return;
    const ackInputIds = Array.isArray(ack?.inputIds)
      ? ack.inputIds : (ack?.inputId ? [ack.inputId] : []);
    const matchesDown = ackInputIds.includes(gesture.downId);
    const matchesUp = gesture.upId !== null && ackInputIds.includes(gesture.upId);
    if (!matchesDown && !matchesUp) return;
    const now = performance.now();
    const downExpired = !gesture.downAck && Number.isFinite(gesture.downDeadline)
      && now > gesture.downDeadline;
    const upExpired = !gesture.upAck && gesture.upId !== null
      && Number.isFinite(gesture.upDeadline) && now > gesture.upDeadline;
    if (downExpired || upExpired) {
      this._markMobileSurfaceUncertain('late-ack');
      return;
    }
    const status = ack?.status;
    if (status !== 'applied' && status !== 'duplicate') {
      this._markMobileSurfaceUncertain(`ack-${String(status || 'unknown')}`);
      return;
    }
    const appliedSeq = Number.isSafeInteger(ack?.appliedSeq) ? ack.appliedSeq : null;
    if (matchesDown && (appliedSeq === null || gesture.downSeq === null || appliedSeq >= gesture.downSeq)) {
      gesture.downAck = true;
    }
    if (matchesUp && (appliedSeq === null || gesture.upSeq === null || appliedSeq >= gesture.upSeq)) {
      gesture.upAck = true;
    }
    this._scheduleMobileSurfaceTimer();
    this._settleMobileSurfaceGestureIfReady();
  },

  getMobileSurfaceContextSnapshot() {
    return { state: this._mobileSurfaceState, generation: this._mobileSurfaceGeneration };
  },

  setViewportInputSupported(supported) {
    this._viewportInputSupported = supported !== false;
    this.updateMobileTextInputState(this.mobileTextInputAdapter?.getSnapshot?.());
    return this._viewportInputSupported;
  },

  _isMobileEditingActionAllowed() {
    const snapshot = this.mobileTextInputAdapter?.getSnapshot?.();
    if (snapshot && (snapshot.composing || snapshot.hasPending || snapshot.deliveryUncertain)) return false;
    return this._viewportInputSupported
      && this._mobileSurfaceState === 'settled' && !this._pendingMouseReset;
  },

  _isDesktopInputActionAllowed() {
    return this.getEffectiveInputGate().allowed;
  },

  _mobileDispatchGate(inputType, action) {
    const gate = this.getEffectiveInputGate();
    // MobileTextInput owns the local draft transaction. A live draft is
    // expected while its accepted text is being committed, so draft reasons
    // are not transport vetoes at this final dispatch boundary.
    const rawBlockedReasons = Array.isArray(gate.blockedReasons) ? gate.blockedReasons : [];
    const blockedReasons = rawBlockedReasons
      .filter((reason) => !['draft-composing', 'draft-pending', 'draft-uncertain'].includes(reason));
    const dispatchGate = {
      allowed: gate.allowed === true || (gate.allowed === false && rawBlockedReasons.length > 0
        && blockedReasons.length === 0),
      blockedReasons,
    };
    if (!dispatchGate.allowed && !blockedReasons.length && rawBlockedReasons.length) {
      dispatchGate.blockedReasons = rawBlockedReasons.slice(0, 16);
    }
    this._recordInputGate(inputType, action, dispatchGate);
    return dispatchGate.allowed;
  },

  _sendMobileText(text) {
    if (!this._mobileDispatchGate('text', 'text')) return false;
    return this.keyboardController?.sendText(text) === true;
  },

  _sendMobileKey(key, modifiers = {}) {
    if (!this._mobileDispatchGate('keyboard', 'key')) return false;
    return this.keyboardController?.sendChord({
      code: key,
      modifiers: {
        shift: Boolean(modifiers.shiftKey),
        ctrl: Boolean(modifiers.ctrlKey),
        alt: Boolean(modifiers.altKey),
        meta: Boolean(modifiers.metaKey),
      },
    }) === true;
  },

  _isAcceptedMobileSurfaceMove(payload = null) {
    const gesture = this._mobileSurfaceGesture;
    if (this._mobileSurfaceState !== 'pending'
      || !gesture?.downId
      || gesture.ended === true
      || gesture.generation !== this._mobileSurfaceGeneration
      || this.activeControlLease?.leaseId !== gesture.leaseId
      || this.activeControlLease?.leaseEpoch !== gesture.leaseEpoch) return false;

    const trackedButtons = new Set(this._pressedMouseButtons);
    this._touchAdapters.forEach((adapter) => {
      const snapshot = adapter?.getSnapshot?.();
      if (snapshot?.activeButton) trackedButtons.add(snapshot.activeButton);
    });
    if (!trackedButtons.size) return false;
    const buttons = Number(payload?.buttons);
    if (!Number.isSafeInteger(buttons) || buttons <= 0) return false;
    const buttonMasks = { left: 1, right: 2, middle: 4 };
    return [...trackedButtons].some((button) => (buttons & (buttonMasks[button] || 0)) !== 0);
  },

  runMobileEditingAction(action, send) {
    if (!['navigation', 'context-change'].includes(action)
      || !this._isMobileEditingActionAllowed() || typeof send !== 'function') return false;
    if (this.mobileTextInputAdapter?.runExternalAction) {
      const context = this._inputTraceContext;
      const focusKind = typeof context?.focusKind === 'string' ? context.focusKind : null;
      return this.mobileTextInputAdapter.runExternalAction(action, send, {
        eventId: Number.isSafeInteger(context?.eventId) ? context.eventId : null,
        ...(focusKind ? { focusKind } : {}),
        ...(context?.remoteOperation === true ? { remoteOperation: true } : {}),
      });
    }
    let result;
    try {
      result = send();
    } catch (_) {
      return false;
    }
    return result === true;
  },

  _sendMobileSurfaceDown(payload) {
    let inputId = null;
    const accepted = this.runMobileEditingAction('context-change', () => {
      inputId = this.sendInput('mouse', 'down', payload);
      return Boolean(inputId);
    });
    if (!accepted || !this._beginMobileSurfaceGesture(inputId)) return null;
    return inputId;
  },

  _sendMobileSurfaceUp(payload) {
    const inputId = this.sendInput('mouse', 'up', payload);
    if (inputId) this._markMobileSurfaceGestureEnded(inputId);
    else if (this._mobileSurfaceState === 'pending') this._markMobileSurfaceUncertain('up-send-failed');
    return inputId;
  },

  _sendMobileSurfaceReset(payload) {
    const inputId = this.sendInput('mouse', 'reset', payload);
    if (this._mobileSurfaceState === 'pending') this._markMobileSurfaceUncertain('mouse-reset');
    return inputId;
  },

  _acceptDesktopWriteAck(ack, inputIds, protectedInputIds = null) {
    const protectedIds = protectedInputIds instanceof Set
      ? protectedInputIds
      : new Set(Array.isArray(protectedInputIds) ? protectedInputIds : []);
    const records = inputIds
      .map((inputId) => this._desktopWritePending.get(inputId))
      .filter((record) => record && !record.retired && record.leaseId === this.activeControlLease?.leaseId
        && record.leaseEpoch === this.activeControlLease?.leaseEpoch
        && record.connectionAttemptId === this._currentConnectionAttemptId()
        && (record.transport !== 'socket' || this._recordSocketIsCurrent(record)));
    if (!records.length) return null;
    if (Number.isInteger(ack?.leaseEpoch)
      && this.activeControlLease
      && ack.leaseEpoch !== this.activeControlLease.leaseEpoch) {
      return { status: 'stale' };
    }

    const status = ack?.status;
    if (status === 'resync-required') {
      this._onReliableAckTimeout({ leaseId: records[0].leaseId, leaseEpoch: records[0].leaseEpoch,
        connectionAttemptId: records[0].connectionAttemptId, action: records[0].action });
      return {status: 'resync-required'};
    }
    if (status === 'applied' || status === 'duplicate') {
      records.forEach(({ inputId }) => {
        if (!protectedIds.has(inputId)) this._deleteDesktopPending(inputId);
      });
      const appliedSeq = Number.isSafeInteger(ack?.appliedSeq) ? ack.appliedSeq : null;
      if (appliedSeq !== null) {
        this._desktopWritePending.forEach((record, inputId) => {
          if (!record.retired && record.seq <= appliedSeq && !protectedIds.has(inputId)
            && record.connectionAttemptId === this._currentConnectionAttemptId()
            && (record.transport !== 'socket' || this._recordSocketIsCurrent(record))) {
            this._deleteDesktopPending(inputId);
          }
        });
      }
      this._scheduleDesktopWriteDeadline();
      this._schedulePendingWheel();
      return { status, ...(appliedSeq === null ? {} : { appliedSeq }) };
    }

    const recoverable = status === 'execution-failed' || status === 'sequence-gap';
    const terminal = recoverable || status === 'stale-lease'
      || status === 'invalid-input' || status === 'unsupported-code' || status === 'resync-required';
    if (!terminal) return { status: 'stale' };

    const appliedSeq = Number.isSafeInteger(ack?.appliedSeq) ? ack.appliedSeq : null;
    if (!recoverable || appliedSeq === null || appliedSeq > this._desktopWriteSequence) {
      // Without an authoritative applied sequence, continuing would guess about
      // native state. Require a new lease to reset Host and local ordering.
      // Keep uncertain reservations until the authoritative lease transition.
      this._clearDesktopWriteTimer();
      this._desktopWriteRecovery = { state: 'reacquire-required', status };
      return { status: 'reacquire-required', failedStatus: status };
    }

    // Host deliberately did not commit the failed write. Rewind only to its
    // reported applied prefix; the failure remains visible to the caller and
    // is never converted into an applied result.
    // A later write can reach Host before the recovery reset sent over a
    // different transport. Keep that exact outstanding reset in the sent
    // bound; do not authorize any later sequence or preserve a failed reset.
    const inFlightResetSeq = [...protectedIds]
      .filter((id) => !inputIds.includes(id))
      .map((id) => this._desktopWritePending.get(id))
      .filter((record) => record && !record.retired && record.type === 'mouse'
        && record.action === 'reset' && record.leaseId === this.activeControlLease?.leaseId
        && record.leaseEpoch === this.activeControlLease?.leaseEpoch
        && record.connectionAttemptId === this._currentConnectionAttemptId()
        && (record.transport !== 'socket' || this._recordSocketIsCurrent(record)))
      .reduce((max, record) => Math.max(max, record.seq), appliedSeq);
    this._desktopWriteSequence = inFlightResetSeq;
    this._desktopWritePending.forEach((record, inputId) => {
      if (record.seq > appliedSeq && !protectedIds.has(inputId)) {
        this._deleteDesktopPending(inputId);
      }
    });
    this._scheduleDesktopWriteDeadline();
    this._desktopWriteRecovery = { state: 'reconciled', status, appliedSeq };
    return { status, recovery: 'reconciled', appliedSeq };
  },

  acceptMouseAck(ack, source, options = {}) {
    let metadata = null;
    if (!options.deferTrace) {
      try { metadata = this.peekInputAckMetadata(ack, source); } catch (_) {}
    }
    if (source) {
      const ids = ack?.inputIds || (ack?.inputId ? [ack.inputId] : []);
      const owned = ids.some(id => {
        const record = this._desktopWritePending.get(id);
        return record && !record.retired && record.resetAckConsumed !== true
          && record.connectionAttemptId === this._currentConnectionAttemptId()
          && (source.transport === 'socket'
            ? record.transport === 'socket' && record.socket === source.socket
              && record.socketId === (source.socket?.id || null)
            : (record.transport === 'datachannel' && record.dataChannel === source.dataChannel)
              || this._ownsResetAckMirrorSource(ack, record, source));
      });
      if (!owned) {
        const result = { status: 'stale' };
        this._noteAckSourceMismatch('mouse', ack, options.deferTrace ? options.traceMetadata : metadata);
        if (!options.deferTrace) this._recordInputAck('mouse', ack, result, metadata);
        return result;
      }
    }
    let result;
    try {
      result = this._acceptMouseAck(ack);
    } catch (error) {
      if (!Object.prototype.hasOwnProperty.call(ack || {}, 'inputType')
        || ack.inputType === 'mouse' || ack.inputType === 'command') {
        if (!options.deferTrace) this._recordInputAck('mouse', ack, { status: 'stale' }, metadata);
      }
      throw error;
    }
    if ((result?.status === 'applied' || result?.status === 'duplicate')
      && ack?.inputType === 'mouse' && Array.isArray(ack.inputIds) && ack.inputIds.length === 1) {
      const record = this._desktopWritePending.get(ack.inputIds[0]);
      // Dual recovery retains this record until the keyboard barrier settles.
      // Consume its optional second source only after C accepted the ACK, so
      // either later copy cannot reschedule or advance that retained record.
      if (record?.type === 'mouse' && record.action === 'reset' && record.transport === 'socket'
        && record.resetAckDataChannel != null
        && record.leaseId === this.activeControlLease?.leaseId
        && record.leaseEpoch === this.activeControlLease?.leaseEpoch
        && record.connectionAttemptId === this._currentConnectionAttemptId()
        && this._recordSocketIsCurrent(record)) record.resetAckConsumed = true;
    }
    if (!Object.prototype.hasOwnProperty.call(ack || {}, 'inputType')
      || ack.inputType === 'mouse' || ack.inputType === 'command') {
      if (!options.deferTrace) this._recordInputAck('mouse', ack, result, metadata);
    }
    return result;
  },

  _acceptMouseAck(ack) {
    const inputIds = Array.isArray(ack?.inputIds) ? ack.inputIds : (ack?.inputId ? [ack.inputId] : []);
    const hasInputType = Boolean(ack && Object.prototype.hasOwnProperty.call(ack, 'inputType'));
    const inputType = ack?.inputType;
    if (hasInputType && inputType !== 'mouse' && inputType !== 'command') return { status: 'stale' };
    if (Object.prototype.hasOwnProperty.call(ack || {}, 'connectionAttemptId')
      && ack.connectionAttemptId !== this._currentConnectionAttemptId()) return { status: 'stale' };
    // This Viewer submits each reset with exactly one ID. Host echoes the
    // submitted IDs and the committed prefix, never a future local sequence.
    // Validate before cumulative ACK handling can prune unrelated writes.
    const resetRecord = inputIds.map(id => this._desktopWritePending.get(id))
      .find(record => record?.action === 'reset' && record.type === 'mouse');
    if (resetRecord && (inputIds.length !== 1 || (hasInputType && inputType !== 'mouse')
      || (['applied', 'duplicate'].includes(ack?.status) && (!Number.isSafeInteger(ack.appliedSeq)
        || ack.appliedSeq < resetRecord.seq || ack.appliedSeq > this._desktopWriteSequence)))) {
      return { status: 'stale' };
    }
    // The fallback below is intentionally allowed to clear a non-recovery
    // mouse reset only when its actual pending record still belongs to the
    // current lease and connection attempt. A late ACK from an old attempt
    // must not wash away the local safety barrier just because it repeats the
    // same input ID.
    if (this._pendingMouseReset && inputIds.includes(this._pendingMouseResetId)) {
      const pendingReset = this._desktopWritePending.get(this._pendingMouseResetId);
      if (pendingReset && (pendingReset.retired || pendingReset.type !== 'mouse' || pendingReset.action !== 'reset'
        || pendingReset.leaseId !== this.activeControlLease?.leaseId
        || pendingReset.leaseEpoch !== this.activeControlLease?.leaseEpoch
        || pendingReset.connectionAttemptId !== this._currentConnectionAttemptId()
        || !this._recordSocketIsCurrent(pendingReset))) {
        return { status: 'stale' };
      }
      if (!pendingReset && Number.isInteger(ack?.leaseEpoch)
        && ack.leaseEpoch !== this.activeControlLease?.leaseEpoch) return { status: 'stale' };
    }
    const recoveryReset = inputType === 'mouse' && this._recoveryCycle?.state === 'waiting'
      ? this._recoveryCycle.mouseReset : null;
    if (recoveryReset && inputIds.includes(recoveryReset.inputId)
      && ack?.leaseEpoch !== this._recoveryCycle.leaseEpoch) {
      return { status: 'stale' };
    }
    if (recoveryReset && inputIds.includes(recoveryReset.inputId)
      && ack?.status !== 'sequence-gap'
      && !this._isOwnedResetRejectionEnvelope(
        ack, recoveryReset, 'mouse', this._recoveryCycle.leaseEpoch,
      )
      && (!Number.isSafeInteger(ack?.appliedSeq) || ack.appliedSeq < recoveryReset.seq)) {
      // A matching reset ID with an older cumulative sequence is not an ACK
      // for this barrier. Reject before the generic ledger can clear it.
      return { status: 'stale' };
    }
    const protectedRecoveryReset = (inputType === 'mouse' || inputType === 'command')
      && this._recoveryCycle?.state === 'waiting'
      && this._sameRecoveryIdentity(this._recoveryCycle)
      ? this._recoveryCycle.mouseReset?.inputId : null;
    const desktopResult = (inputType === 'mouse' || inputType === 'command')
      ? this._acceptDesktopWriteAck(ack, inputIds, protectedRecoveryReset ? [protectedRecoveryReset] : null)
      : null;
    this._handleMobileSurfaceAck(ack);
    let recoverySequenceGapRetried = false;
    if (inputType === 'mouse' && ack?.status === 'sequence-gap') {
      recoverySequenceGapRetried = this._handleRecoverySequenceGap(ack);
    }
    if (inputType === 'mouse' && this._recoveryCycle?.state === 'waiting') {
      const reset = this._recoveryCycle.mouseReset;
      const ownedFailure = this._isOwnedResetRejectionAck(
        ack, reset, 'mouse', this._recoveryCycle.leaseEpoch, desktopResult,
      );
      const ownedEnvelope = this._isOwnedResetEnvelope(
        ack, reset, 'mouse', this._recoveryCycle.leaseEpoch,
      ) && ack.appliedSeq >= reset.seq;
      if (ownedFailure
        && !recoverySequenceGapRetried) {
        this._markRecoveryFailure(`mouse-reset-ack-${String(ack.status || 'rejected')}`);
      } else if (ownedEnvelope && !recoverySequenceGapRetried) {
        this._handleRecoveryAck('mouse', ack, desktopResult);
      }
    }
    if (desktopResult && inputType === 'command') return desktopResult;
    if (desktopResult && desktopResult.status !== 'stale'
      && desktopResult.status !== 'reacquire-required') {
      if (desktopResult.status !== 'applied' && desktopResult.status !== 'duplicate') return desktopResult;
      if (!this._pendingMouseReset) return desktopResult;
    } else if (desktopResult && desktopResult.status === 'reacquire-required') {
      return desktopResult;
    } else if (hasInputType && inputType === 'mouse' && !this._pendingMouseReset) {
      return { status: 'stale' };
    }
    if (desktopResult?.status === 'stale') return desktopResult;
    if (!this._pendingMouseReset) return desktopResult || { status: 'stale' };
    if (!this._pendingMouseResetId || !inputIds.includes(this._pendingMouseResetId)) return { status: 'stale' };
    if (ack?.status !== 'applied' && ack?.status !== 'duplicate') return { status: 'stale' };
    this._pendingMouseReset = false;
    this._pendingMouseResetId = null;
    this._touchAdapters.forEach((adapter) => adapter.rearm?.());
    this._touchAdapters.forEach((adapter) => adapter.flushPending?.());
    if (this._pendingWheel) {
      const wheel = this._pendingWheel;
      this._pendingWheel = null;
      this.queueWheel(wheel);
    }
    return { status: ack.status };
  },

  setupEventListeners() {
    const video = this.videoElement;
    video.setAttribute('tabindex', '0');
    video.style.outline = 'none';
    this.bindMouseEvents(video);
    this.bindTouchAdapter(video);
    const relayImage = document.getElementById('relayImage');
    if (relayImage) {
      relayImage.setAttribute('tabindex', '0');
      relayImage.style.outline = 'none';
      this.bindMouseEvents(relayImage);
      this.bindTouchAdapter(relayImage);
    }
    const isMobileTextEvent = (event) => event?.target === document.getElementById('mobileTextInput');
    const isPhysicalModifierKey = (event) => /^(Control|Shift|Alt|Meta)(Left|Right)$/.test(event?.code || '');
    document.addEventListener('keydown', (event) => {
      if (isMobileTextEvent(event)) return;
      const eventId = this._beginInputTraceDom('keyboard', 'key', 'down', event?.target);
      this._withInputTraceEvent(eventId, () => {
        const gate = this.getEffectiveInputGate();
        this._recordInputGate('keyboard', 'key', gate);
        if (!gate.allowed) return;
        if (isPhysicalModifierKey(event)) {
          this.keyboardController?.handleDomEvent(event);
          return;
        }
        this.runMobileEditingAction('context-change', () => (
          this.keyboardController?.handleDomEvent(event) === true
        ));
      }, { clearAfter: true });
    });
    document.addEventListener('keyup', (event) => {
      if (isMobileTextEvent(event)) return;
      const eventId = this._beginInputTraceDom('keyboard', 'key', 'up', event?.target, {
        refreshEligibility: true,
      });
      this._withInputTraceEvent(eventId, () => {
        this._recordInputGate('keyboard', 'key', { allowed: true, blockedReasons: [] });
        this.keyboardController?.handleDomEvent(event);
      }, { clearAfter: true, refreshEligibility: true });
    });
    video.addEventListener('click', (event) => {
      if (!this.focusDesktopSurface(video, 'surface-user')) event.preventDefault?.();
    });
    relayImage?.addEventListener('click', (event) => {
      if (!this.focusDesktopSurface(relayImage, 'surface-user')) event.preventDefault?.();
    });
    // A transient <video> pause must not override the media/control input gate.
    // While media is applied-active and lease is live, desktop input stays enabled.
    video.addEventListener('pause', () => {
      if (typeof WebRTC !== 'undefined' && typeof WebRTC.syncDesktopInputGate === 'function') {
        WebRTC.syncDesktopInputGate();
        return;
      }
      this.setActive(false);
    });
    video.addEventListener('contextmenu', (event) => event.preventDefault());
    relayImage?.addEventListener('contextmenu', (event) => event.preventDefault());
    window.addEventListener('blur', () => {
      this.releasePointer('window-blur');
      // Do not sendReset when DC is already down — that expires the lease and
      // leaves RESET_REQUIRED until the next control-grant (which we no longer
      // fire on a live PC).
      const dcOpen = typeof WebRTC !== 'undefined' && WebRTC.inputChannel?.readyState === 'open';
      if (dcOpen) this.resetKeyboard('window-blur');
      else this.parkKeyboard('window-blur');
    });
    window.addEventListener('focus', () => {
      // A short focus loss does not necessarily produce a visibilitychange or
      // a media frame. Reconcile a parked/uncertain surface at the focus edge,
      // while _recoveryNeedsReset keeps a healthy ACK-pending blur idempotent.
      this._maybeAutoRecover('window-focus');
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.releasePointer('visibility-hidden');
        const dcOpen = typeof WebRTC !== 'undefined' && WebRTC.inputChannel?.readyState === 'open';
        if (dcOpen) this.resetKeyboard('visibility-hidden');
        else this.parkKeyboard('visibility-hidden');
        return;
      }
      this._maybeAutoRecover('visibility-visible');
    });
  },

  detectDefaultKeyboardMode() {
    const platform = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
    return platform.includes('win') ? 'windows' : 'mac';
  },

  setupKeyboardMode() {
    const saved = localStorage.getItem('wrd_keyboard_mode');
    this.keyboardMode = saved || this.detectDefaultKeyboardMode();
    this.keyboardController?.setMode(this.keyboardMode);
    this.updateKeyboardModeButton();
    const button = document.getElementById('keyboardModeBtn');
    button?.addEventListener('click', (event) => {
      event.preventDefault();
      this.keyboardMode = this.keyboardMode === 'windows' ? 'mac' : 'windows';
      localStorage.setItem('wrd_keyboard_mode', this.keyboardMode);
      this.keyboardController?.setMode(this.keyboardMode);
      this.updateKeyboardModeButton();
    });
  },

  updateKeyboardModeButton() {
    const button = document.getElementById('keyboardModeBtn');
    if (button) button.textContent = this.keyboardMode === 'windows' ? '键盘：Win(Ctrl->Cmd)' : '键盘：Mac';
  },

  updateKeyboardUI() {
    const display = document.getElementById('keyInputDisplay');
    if (!display) {
      this.updateMobileTextInputState(this.mobileTextInputAdapter?.getSnapshot());
      return;
    }
    const raw = this.keyboardController?.getSnapshot().state || 'INACTIVE';
    const effectiveGate = this.getEffectiveInputGate();
    // The controller can be READY while a downstream surface, draft, viewport,
    // media, or recovery veto still blocks new input. Do not present that raw
    // transport state as user-visible readiness.
    const displayState = raw === 'READY' && !effectiveGate.allowed ? 'BLOCKED' : raw;
    const labels = {
      INACTIVE: '键盘：未激活',
      READY: '键盘：就绪',
      BLOCKED: '键盘：阻塞',
      RESET_REQUIRED: '键盘：需复位',
      'reacquire-required': '键盘：需重获控制',
      revoked: '键盘：已撤销',
      blocked: '键盘：阻塞',
      ready: '键盘：就绪',
    };
    renderKeyboardUi(display, { textContent: labels[displayState] || `键盘：${displayState}` });
    if (display.dataset.state !== displayState) display.dataset.state = displayState;
    this.updateMobileTextInputButton();
    this.updateMobileTextInputState(this.mobileTextInputAdapter?.getSnapshot());
    this.updateMobileVirtualModifierButtons();
  },

  getEffectiveInputGate() {
    const blockedReasons = [];
    const add = (reason) => {
      if (reason && !blockedReasons.includes(reason)) blockedReasons.push(reason);
    };
    const mobile = this.mobileTextInputAdapter?.getSnapshot?.() || null;
    const controller = this.keyboardController?.getSnapshot?.() || {};
    const transport = this.keyboardTransport?.getSnapshot?.() || {};
    const cycle = this._recoveryCycle || {};

    if (!this.activeControlLease) add('no-active-control');
    if (!this.isActive) add('inactive');
    if (!this._viewportInputSupported) add('viewport-unsupported');

    if (typeof WebRTC !== 'undefined' && typeof WebRTC.getDesktopInputGateSnapshot === 'function') {
      const mediaGate = WebRTC.getDesktopInputGateSnapshot();
      if (!mediaGate?.enabled) {
        const reasons = Array.isArray(mediaGate?.blockedReasons)
          ? mediaGate.blockedReasons : [];
        if (reasons.length) reasons.forEach((reason) => add(String(reason)));
        else add('media-gate');
      }
    }

    const transportState = String(transport.state || '').toLowerCase();
    const controllerState = String(controller.state || '').toLowerCase();
    if (['blocked', 'reacquire-required', 'revoked'].includes(transportState)) {
      add(`keyboard-transport-${transportState}`);
    }
    if (controllerState === 'reset_required' || controllerState === 'reset-required') {
      add('keyboard-reset-pending');
    } else if (controllerState === 'blocked') {
      add('keyboard-blocked');
    }

    if (this._mobileSurfaceState === 'pending') add('surface-pending');
    if (this._mobileSurfaceState === 'uncertain') add('surface-uncertain');
    if (this._pendingMouseReset) add('mouse-reset-pending');
    if (this._desktopWriteRecovery?.state === 'reacquire-required') {
      add('desktop-write-reacquire-required');
    }
    if (mobile?.composing) add('draft-composing');
    if (mobile?.hasPending) add('draft-pending');
    if (mobile?.deliveryUncertain) add('draft-uncertain');
    if (this.activeControlLease && this._transportContextRecoveryPending && cycle.state !== 'failed') {
      add('recovery-waiting');
    }
    if (cycle.state === 'waiting') add('recovery-waiting');
    if (cycle.state === 'failed') add('recovery-failed');

    return {
      allowed: blockedReasons.length === 0,
      blockedReasons,
      recovery: this._recoverySnapshot(),
    };
  },

  updateMobileVirtualModifierButtons() {
    const active = new Set(this.keyboardController?.getSnapshot().virtualModifiers || []);
    document.querySelectorAll?.('[data-mobile-modifier]').forEach((button) => {
      renderKeyboardUi(button, {}, { 'aria-pressed': String(active.has(button.dataset.mobileModifier)) });
    });
  },

  supportsMobileTextInput() {
    return Number((typeof navigator !== 'undefined' && navigator.maxTouchPoints) || 0) > 0
      || (typeof window !== 'undefined' && 'ontouchstart' in window);
  },

  updateMobileTextInputButton() {
    const button = document.getElementById('mobileTextInputBtn');
    if (!button) return;
    const capabilities = typeof ChromeLayout !== 'undefined'
      && typeof ChromeLayout.getCapabilities === 'function'
      && typeof WebRTC !== 'undefined' && typeof WebRTC.getChromeSnapshot === 'function'
      ? ChromeLayout.getCapabilities(WebRTC.getChromeSnapshot()) : null;
    const disabled = !this.isActive || (capabilities ? !capabilities.canSendDesktopInput : false);
    renderKeyboardUi(button, {
      hidden: !this.supportsMobileTextInput()
        || (capabilities ? !capabilities.mediaReady || capabilities.terminalActive : false),
      disabled,
    }, { 'aria-disabled': String(disabled) });
  },

  setupInputRecoveryUi() {
    if (this._inputRecoveryUiBound) return;
    const notice = document.getElementById('inputRecoveryNotice');
    const retry = document.getElementById('inputRecoveryRetryBtn');
    const control = document.getElementById('inputRecoveryControlBtn');
    const draft = document.getElementById('inputRecoveryDraftBtn');
    if (!notice && !retry && !control && !draft) return;
    retry?.addEventListener('pointerdown', (event) => event.preventDefault?.());
    retry?.addEventListener('click', (event) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      this.requestInputRecovery({ source: 'user' });
      this.updateInputRecoveryUI();
    });
    control?.addEventListener('pointerdown', (event) => event.preventDefault?.());
    control?.addEventListener('click', (event) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      const webRtc = typeof WebRTC !== 'undefined' ? WebRTC : null;
      if (!webRtc) return;
      const hasActiveControl = Boolean(webRtc.hasActiveControl?.() || this.activeControlLease);
      if (hasActiveControl) {
        // Releasing is deliberately separate from acquiring. This prevents a
        // recovery click from silently taking over a control lease again.
        this._recoveryControlReacquireRequired = true;
        const mobile = this.mobileTextInputAdapter?.getSnapshot?.() || {};
        this._preserveUserReleaseDraft = Boolean(mobile.hasPending || mobile.composing);
        try {
          webRtc.releaseControl?.('input-recovery-user');
        } finally {
          this._preserveUserReleaseDraft = false;
        }
      } else if (this._recoveryControlReacquireRequired) {
        // The second, explicit click is the only path that requests a lease.
        webRtc.requestControl?.();
      } else {
        // A read-only viewer may still have a stale surface barrier; expose
        // the same explicit request action without manufacturing a lease.
        this._recoveryControlReacquireRequired = true;
        webRtc.requestControl?.();
      }
      this.updateInputRecoveryUI();
    });
    draft?.addEventListener('pointerdown', (event) => event.preventDefault?.());
    draft?.addEventListener('click', (event) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      // This button only opens the local editor for inspection.  It never
      // discards or resends the retained draft and never requests control.
      const dock = document.getElementById('mobileInputDock');
      if (dock) dock.hidden = false;
      document.body?.classList?.add?.('mobile-input-visible');
      this.mobileTextInputAdapter?.show?.();
      this.updateInputRecoveryUI();
    });
    this._inputRecoveryUiBound = true;
  },

  updateInputRecoveryUI() {
    this.setupInputRecoveryUi();
    const notice = document.getElementById('inputRecoveryNotice');
    const noticeStatus = document.getElementById('inputRecoveryNoticeStatus');
    const noticeText = document.getElementById('inputRecoveryNoticeText');
    const retry = document.getElementById('inputRecoveryRetryBtn');
    const control = document.getElementById('inputRecoveryControlBtn');
    const draft = document.getElementById('inputRecoveryDraftBtn');
    const gate = this.getEffectiveInputGate();
    const mobile = this.mobileTextInputAdapter?.getSnapshot?.() || {};
    const recovery = gate.recovery || {};
    const waiting = recovery.state === 'waiting';
    const failed = recovery.state === 'failed';
    // A pending/composing value is routine while an edit or reliable surface
    // ACK is in flight. The recovery overlay is for a retained draft whose
    // context is actually blocked/uncertain; the mobile status/retry controls
    // continue to describe ordinary pending work in the dock.
    const contextBlocked = mobile.deliveryUncertain === true
      || ['blocked', 'uncertain'].includes(mobile.status);
    const draftBlocked = Boolean(mobile.hasPending && contextBlocked);
    const surfaceBlocked = gate.blockedReasons.includes('surface-uncertain');
    const webRtc = typeof WebRTC !== 'undefined' ? WebRTC : null;
    const sessionSnapshot = webRtc?.getDesktopSessionSnapshot?.() || null;
    const uiPhase = String(sessionSnapshot?.uiPhase || webRtc?.uiPhase || '').toLowerCase();
    const attemptId = this._currentConnectionAttemptId();
    // Transport instances are initialized before a viewer has started a
    // session.  Their revoked/uncertain state is an implementation detail and
    // must not create a recovery notice on the idle landing page.  A phase,
    // connection attempt, lease, or retained draft is the evidence that the
    // user has real session context.
    const hasSessionContext = uiPhase && uiPhase !== 'idle'
      || Boolean(attemptId)
      || Boolean(this.activeControlLease)
      || Boolean(mobile.hasPending || mobile.composing || mobile.deliveryUncertain);
    const hasActiveControl = Boolean(this.activeControlLease);
    const controlState = String(webRtc?.controlState?.state || '').toUpperCase();
    const controlTransitioning = controlState === 'GRANTING' || controlState === 'REVOKING';
    const controllerId = webRtc?.controlState?.controllerViewerId;
    const otherController = controlState === 'ACTIVE' && !webRtc?.controlState?.controller
      && Boolean(controllerId && controllerId !== webRtc?.socket?.id);
    const reacquireRequired = this._recoveryControlReacquireRequired === true;
    const recoveryContext = hasSessionContext && (waiting || failed);
    const contextRecoveryPending = Boolean(this._transportContextRecoveryPending);
    const retainedDraftContext = Boolean(mobile.hasPending || mobile.composing || mobile.deliveryUncertain)
      && (contextBlocked || surfaceBlocked);
    const leaseRecoveryContext = hasSessionContext && reacquireRequired;
    const show = recoveryContext || (contextRecoveryPending && hasSessionContext)
      || retainedDraftContext || leaseRecoveryContext;
    const failedReasonMessages = {
      'input-capacity': '等待确认的输入过多，复位尚未发送。请点击“重试恢复”。',
      'mouse-reset-send-failed': '鼠标状态复位发送失败，请点击“重试恢复”，或释放后重新获取控制。',
      'keyboard-reset-send-failed': '键盘状态复位发送失败，请点击“重试恢复”，或释放后重新获取控制。',
      'mouse-reset-retry-failed': '鼠标状态复位重试失败，请点击“重试恢复”，或释放后重新获取控制。',
      'recovery-timeout': '输入恢复确认超时，请点击“重试恢复”，或释放后重新获取控制。',
      'mouse-reset-ack-stale-lease': '鼠标复位被旧控制租约拒绝，请释放后重新获取控制。',
      'mouse-reset-ack-invalid-input': '鼠标复位输入无效，请释放后重新获取控制。',
      'mouse-reset-ack-unsupported-code': '鼠标复位包含不支持的输入，请释放后重新获取控制。',
      'mouse-reset-ack-execution-failed': '鼠标复位执行失败，请点击“重试恢复”，或释放后重新获取控制。',
      'keyboard-reset-ack-stale-lease': '键盘复位被旧控制租约拒绝，请释放后重新获取控制。',
      'keyboard-reset-ack-invalid-input': '键盘复位输入无效，请释放后重新获取控制。',
      'keyboard-reset-ack-unsupported-code': '键盘复位包含不支持的按键，请释放后重新获取控制。',
      'keyboard-reset-ack-execution-failed': '键盘复位执行失败，请点击“重试恢复”，或释放后重新获取控制。',
    };
    const intent = webRtc?._currentControlAcquireIntent?.();
    const expired = webRtc?.controlState?.reason === 'lease-expired'
      || this._transportContextRecoveryPending?.reason === 'lease-expired'
      || Number.isSafeInteger(intent?.expiredEpoch);
    const offline = webRtc?.socket?.connected === false;
    const controlMessage = () => {
      if (webRtc?.manualDisconnect || webRtc?._superseded) return '当前连接已结束，请重新连接后再请求控制。';
      if (offline) return '信令连接已中断，正在等待重新连接。';
      if (webRtc?.controlState?.hostOnline === false) return '远程主机离线，正在等待主机上线。';
      if (webRtc?.isControlResetBlocked?.()) return '远程主机尚未确认输入复位，暂时无法请求控制。';
      if (controlState === 'GRANTING') return '正在请求控制，请稍候…';
      if (otherController) return '其他页面正在控制桌面。';
      if (intent?.waiting && intent.remaining > 0) {
        return expired ? '控制权已过期，正在等待自动重新申请。' : '正在等待输入状态复位，确认后自动请求控制。';
      }
      if (controlTransitioning) return '正在等待远程主机确认输入复位。';
      if (expired) return '控制权已过期，请点击“请求控制”恢复输入。';
      return '控制已释放，请点击“请求控制”恢复输入。旧输入不会自动重发。';
    };
    const message = !hasActiveControl && show
      ? controlMessage() + (draftBlocked ? '本地草稿已保留，请核对。' : '')
      : reacquireRequired && hasActiveControl
      ? '当前控制无法继续复位，请点击“重试恢复”重新申请控制。'
      : waiting
      ? '正在安全复位输入，请稍候…'
      : failed
        ? failedReasonMessages[recovery.reason]
          || '输入恢复未确认，请点击“重试恢复”，或释放后重新获取控制。'
        : draftBlocked
          ? '本地草稿未自动发送，请打开草稿核对或放弃。'
          : contextRecoveryPending && hasActiveControl
            ? '输入传输已变化，等待当前控制上下文复位。'
          : surfaceBlocked
            ? '远程按键状态未确认，请重试恢复。'
            : contextBlocked
              ? '输入上下文未确认，已保持安全状态。'
              : '';
    if (notice) {
      renderKeyboardUi(notice, { hidden: !show });
      renderKeyboardUi(notice, {}, { 'aria-hidden': String(!show) });
      if (noticeText) renderKeyboardUi(noticeText, { textContent: message });
      else if (noticeStatus) renderKeyboardUi(noticeStatus, { textContent: message });
      renderKeyboardUi(noticeStatus || notice, {}, { 'aria-busy': String(waiting) });
    }
    if (retry) {
      const retryableContext = hasActiveControl && !mobile.composing
        && (reacquireRequired || contextRecoveryPending || (contextBlocked && !draftBlocked && !this._mobileResetPending));
      renderKeyboardUi(retry, { hidden: !hasActiveControl || !(waiting || failed || surfaceBlocked || retryableContext) });
      renderKeyboardUi(retry, { disabled: !hasActiveControl || waiting || (!failed && !surfaceBlocked && !retryableContext) });
    }
    if (control) {
      const canOfferControl = show && !webRtc?.manualDisconnect && !webRtc?._superseded;
      renderKeyboardUi(control, { hidden: !canOfferControl });
      // Releasing the current lease is a safe escape hatch even while the
      // dual reset is waiting. Only an in-flight control transition disables
      // the button; retry itself remains non-repeatable during `waiting`.
      renderKeyboardUi(control, { disabled: controlTransitioning
        || (!hasActiveControl && (offline || webRtc?.controlState?.hostOnline === false)) });
      renderKeyboardUi(control, { textContent: hasActiveControl ? '释放当前控制'
        : otherController ? '请求接管' : '请求控制' });
      renderKeyboardUi(control, {}, { 'aria-label': control.textContent });
    }
    if (draft) {
      renderKeyboardUi(draft, { hidden: !draftBlocked });
      renderKeyboardUi(draft, { disabled: !draftBlocked });
    }
    webRtc?.syncInputGateUI?.();
  },

  updateMobileTextInputState(snapshot = null) {
    const state = snapshot || this.mobileTextInputAdapter?.getSnapshot?.();
    const status = document.getElementById('mobileInputStatus');
    const retry = document.getElementById('mobileInputRetryBtn');
    const discard = document.getElementById('mobileInputDiscardBtn');
    const viewportUnsupported = this._viewportInputSupported === false;
    if (!state) {
      if (status) {
        renderKeyboardUi(status, { hidden: !viewportUnsupported });
        renderKeyboardUi(status, { textContent: viewportUnsupported ? MOBILE_VIEWPORT_UNSUPPORTED_HINT : '' });
      }
      if (retry) renderKeyboardUi(retry, { hidden: true });
      if (discard) renderKeyboardUi(discard, { hidden: true });
      this.updateInputRecoveryUI();
      return;
    }
    const labels = {
      pending: '有未发送内容',
      composing: '输入法组合中',
      blocked: '暂不可输入',
      uncertain: '输入位置或连接已变化，请核对远端后放弃本地草稿',
    };
    const hasDraft = Boolean(state.hasPending);
    const hasRecovery = Boolean(state.deliveryUncertain);
    const showStatus = viewportUnsupported || hasDraft || hasRecovery || state.status === 'composing';
    if (status) {
      const labelsForState = labels[state.status] || '';
      const label = [labelsForState, viewportUnsupported ? MOBILE_VIEWPORT_UNSUPPORTED_HINT : '']
        .filter(Boolean).join('；');
      renderKeyboardUi(status, { hidden: !showStatus || !label });
      renderKeyboardUi(status, { textContent: label });
    }
    if (retry) {
      renderKeyboardUi(retry, { hidden: !hasDraft });
      renderKeyboardUi(retry, { disabled: !state.retryable });
    }
    if (discard) {
      renderKeyboardUi(discard, { hidden: !(hasDraft || hasRecovery) });
      renderKeyboardUi(discard, { disabled: !(hasDraft || hasRecovery) });
    }
    this.updateInputRecoveryUI();
  },

  clearMobileTextInputDock() {
    this._mobileTextReturnFocus = null;
    const dock = document.getElementById('mobileInputDock');
    if (dock) dock.hidden = true;
    document.body?.classList?.remove?.('mobile-input-visible');
    document.getElementById('mobileTextInputBtn')?.setAttribute?.('aria-pressed', 'false');
  },

  focusDesktopSurface(element, reason) {
    if (!['surface-user', 'initial-ready', 'restore'].includes(reason)) return false;
    if (typeof document === 'undefined' || !this.isActive || !element?.isConnected) return false;
    if (reason === 'surface-user' && !this._isDesktopInputActionAllowed()) return false;
    const active = document.activeElement;
    const terminal = document.getElementById('terminalPanel');
    const editing = active?.matches?.('input,textarea,select,[contenteditable="true"]')
      || active?.closest?.('.modal')
      || (terminal && !terminal.hidden && !terminal.classList?.contains?.('hidden'));
    if (reason !== 'surface-user' && editing) return false;
    if (typeof element.focus !== 'function') return false;
    element.focus();
    if (reason === 'restore') this._maybeAutoRecover('surface-restore');
    return document.activeElement === element;
  },

  setActive(active, meta = {}) {
    const want = Boolean(active);
    // Desktop writes remain gated by WebRTC.canEnableDesktopInput when available.
    let next = want;
    if (want && typeof WebRTC !== 'undefined' && typeof WebRTC.canEnableDesktopInput === 'function') {
      next = Boolean(WebRTC.canEnableDesktopInput());
    }
    const wasActive = this.isActive;
    if (!next && wasActive) {
      const reason = meta.reason || 'deactivated';
      this.releasePointer(reason);
      // resetKeyboard:true  → always
      // resetKeyboard:false → never (caller already reset, or media-gate only)
      // undefined           → only when no control lease remains
      const shouldResetKeyboard = meta.resetKeyboard === true
        || (meta.resetKeyboard !== false && !this.activeControlLease);
      if (shouldResetKeyboard) this.resetKeyboard(meta.keyboardResetReason || reason);
    }
    this.isActive = next;
    const lifecycleReason = meta.reason || (next ? 'active' : 'inactive');
    const lifecycleObservation = JSON.stringify([
      next,
      lifecycleReason,
      this.activeControlLease?.leaseId || null,
      Number.isInteger(this.activeControlLease?.leaseEpoch)
        ? this.activeControlLease.leaseEpoch : null,
      this._currentConnectionAttemptId(),
    ]);
    if (this._lastActiveLifecycleObservation !== lifecycleObservation) {
      this._lastActiveLifecycleObservation = lifecycleObservation;
      this._recordInputTrace('lifecycle', {
        inputType: 'control',
        action: next ? 'active' : 'inactive',
        state: next ? 'active' : 'inactive',
        reason: lifecycleReason,
        accepted: next === true,
        source: 'lifecycle',
      });
    }
    this.updateKeyboardUI();
    if (next) this._maybeAutoRecover('active');
  },

  resetKeyboard(reason) {
    if (this._suspendedControlLease && !this.activeControlLease) {
      // Blur/visibility can follow the socket disconnect. Keep the saved
      // sequence context parked until the same-session grant can reset it.
      return this.parkKeyboard(reason);
    }
    this.lastKeyboardResetReason = reason;
    this._mobileResetPending = true;
    this.clearMobileTextInputDock();
    this.mobileTextInputAdapter?.invalidateContext?.(reason);
    this._resetMobileSurfaceContext({ preserveUncertainty: true });
    this.updateMobileTextInputButton();
    const accepted = Boolean(this.keyboardController?.reset(reason));
    this._mobileResetPending = accepted && Boolean(this._captureKeyboardReset());
    if (!accepted) {
      this._mobileResetPending = false;
      this.mobileTextInputAdapter?.onTransportState('reacquire-required');
    }
    this._recordInputTrace('lifecycle', {
      inputType: 'keyboard', action: 'reset', state: accepted ? 'pending' : 'failed',
      reason: reason || 'reset', accepted, source: 'lifecycle',
    });
    return accepted;
  },

  parkKeyboard(reason) {
    this.lastKeyboardResetReason = reason;
    this.clearMobileTextInputDock();
    this.mobileTextInputAdapter?.invalidateContext?.(reason);
    this._resetMobileSurfaceContext({ preserveUncertainty: true });
    this.updateMobileTextInputButton();
    if (this.keyboardController && typeof this.keyboardController.park === 'function') {
      this.keyboardController.park(reason);
      this._recordInputTrace('lifecycle', {
        inputType: 'keyboard', action: 'pause', state: 'paused',
        reason: reason || 'manual', accepted: true, source: 'lifecycle',
      });
      this.updateKeyboardUI();
      return true;
    }
    this._recordInputTrace('lifecycle', {
      inputType: 'keyboard', action: 'pause', state: 'paused',
      reason: reason || 'manual', accepted: false, source: 'lifecycle',
    });
    return false;
  },

  getDiagnosticState() {
    const controller = this.keyboardController?.getSnapshot() || {};
    const transport = this.keyboardTransport?.getSnapshot() || {};
    const rawGate = (typeof WebRTC !== 'undefined' && typeof WebRTC.getDesktopInputGateSnapshot === 'function')
      ? WebRTC.getDesktopInputGateSnapshot()
      : null;
    const effectiveGate = this.getEffectiveInputGate();
    const gate = rawGate ? {
      enabled: rawGate.enabled === true,
      hasActiveControl: rawGate.hasActiveControl === true,
      manualDisconnect: rawGate.manualDisconnect === true,
      mediaState: safeDiagnosticEnum(rawGate.mediaState, INPUT_DIAGNOSTIC_MEDIA_STATES),
      runtimePhase: safeDiagnosticEnum(rawGate.runtimePhase, INPUT_DIAGNOSTIC_RUNTIME_PHASES),
      inputIsActive: rawGate.inputIsActive == null ? null : rawGate.inputIsActive === true,
      blockedReasons: safeDiagnosticReasons(rawGate.blockedReasons),
    } : null;
    const mobile = this.mobileTextInputAdapter?.getSnapshot?.() || {};
    const desktopWriteRecovery = this._desktopWriteRecovery;
    const safeDesktopWriteRecovery = desktopWriteRecovery ? {
      state: safeDiagnosticEnum(desktopWriteRecovery.state,
        new Set(['reacquire-required', 'reconciled']), 'reacquire-required'),
      status: safeDiagnosticEnum(desktopWriteRecovery.status, INPUT_DIAGNOSTIC_ACK_STATUSES),
      ...(Number.isSafeInteger(desktopWriteRecovery.appliedSeq) && desktopWriteRecovery.appliedSeq >= 0
        ? { appliedSeq: safeDiagnosticInteger(desktopWriteRecovery.appliedSeq) } : {}),
    } : null;
    return {
      keyboardMode: safeDiagnosticEnum(controller.mode || this.keyboardMode,
        new Set(['windows', 'mac'])),
      isActive: this.isActive,
      hasLease: Boolean(this.activeControlLease),
      leaseEpoch: safeDiagnosticInteger(this.activeControlLease?.leaseEpoch),
      gate,
      effectiveGate: {
        allowed: effectiveGate.allowed === true,
        blockedReasons: safeDiagnosticReasons(effectiveGate.blockedReasons),
        recovery: this._recoverySnapshot(),
      },
      surface: {
        state: safeDiagnosticEnum(this._mobileSurfaceState, INPUT_DIAGNOSTIC_SURFACE_STATES, 'settled'),
        generation: safeDiagnosticInteger(this._mobileSurfaceGeneration),
      },
      draft: {
        composing: mobile.composing === true,
        hasPending: mobile.hasPending === true,
        deliveryUncertain: mobile.deliveryUncertain === true,
        status: safeDiagnosticEnum(mobile.status, INPUT_DIAGNOSTIC_DRAFT_STATUSES, 'idle'),
      },
      viewport: { inputSupported: this._viewportInputSupported !== false },
      recovery: this._recoverySnapshot(),
      keyboard: {
        leaseState: safeDiagnosticEnum(controller.state, INPUT_DIAGNOSTIC_KEYBOARD_STATES, 'INACTIVE'),
        epoch: safeDiagnosticInteger(transport.epoch),
        lastSent: safeDiagnosticInteger(transport.lastSent),
        lastApplied: safeDiagnosticInteger(transport.lastApplied),
        pendingCount: safeDiagnosticInteger(transport.pendingCount, 256),
        pressedCount: safeDiagnosticInteger(controller.pressedKeyCount, 256),
        modifierMask: safeDiagnosticInteger(this.modifierMask, 0x1fffff),
        adapter: safeDiagnosticEnum(transport.adapter, INPUT_DIAGNOSTIC_ADAPTERS),
        lastResetReason: safeDiagnosticReason(this.lastKeyboardResetReason),
      },
      pressedMouseButtonCount: safeDiagnosticInteger(this._pressedMouseButtons.size, 32),
      pendingMouseReset: this._pendingMouseReset === true,
      desktopWriteRecovery: safeDesktopWriteRecovery,
    };
  },

  _newInputId() {
    return `inp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  },

  prepareLabInput(type, action, payload) {
    const lease = this.activeControlLease;
    if (!lease || !this._canSendInput(type, action, payload)) return null;
    const reservation = Object.freeze({ inputId: `lab_${this._newInputId()}` });
    this._labPreparedInputs.set(reservation, {
      type, action, payload, inputId: reservation.inputId,
      leaseId: lease.leaseId, leaseEpoch: lease.leaseEpoch,
    });
    return reservation;
  },

  dispatchPreparedLabInput(reservation) {
    const prepared = reservation && this._labPreparedInputs.get(reservation);
    if (!prepared) return null;
    // Claiming consumes the local reservation even when delivery cannot start;
    // the Host reservation is one-use as well, so retrying would be unsafe.
    this._labPreparedInputs.delete(reservation);
    if (this.activeControlLease?.leaseId !== prepared.leaseId
        || this.activeControlLease?.leaseEpoch !== prepared.leaseEpoch) return null;
    return this._sendInput(prepared.type, prepared.action, prepared.payload, prepared.inputId);
  },

  _canSendInput(type, action, payload, acceptedGestureMove = null) {
    const lease = this.activeControlLease;
    if (!lease) return false;
    // Mouse/DOM keyboard path requires the media gate (isActive). Toolbar commands
    // like showDock only need the control lease so they keep working across brief
    // 0-FPS / media-ready gaps on full-relay.
    // Mouse up/reset are safety releases: they must still flow when the gate flips
    // mid-gesture, otherwise Host keeps a pressed button and every move becomes a drag.
    const isMouseSafetyRelease = type === 'mouse' && (action === 'up' || action === 'reset');
    const isAcceptedGestureMove = acceptedGestureMove ?? (type === 'mouse' && action === 'move'
      && this._isAcceptedMobileSurfaceMove(payload));
    // A toolbar command may ignore a media-only pause, but must not change
    // remote state between the keyboard and pointer acknowledgements.
    if (!isMouseSafetyRelease && ((type !== 'command' && this._transportContextRecoveryPending)
      || this._recoveryCycle?.state === 'waiting' || this._recoveryCycle?.state === 'failed')) return false;
    if (!this._viewportInputSupported && !isMouseSafetyRelease && !isAcceptedGestureMove) return false;
    if (type !== 'command' && !isMouseSafetyRelease && !this.isActive) return false;
    return true;
  },

  _sendInput(type, action, payload, inputId) {
    const lease = this.activeControlLease;
    const traceInputType = this._traceInputType(type);
    const isMouseSafetyRelease = type === 'mouse' && (action === 'up' || action === 'reset');
    const isAcceptedGestureMove = type === 'mouse' && action === 'move'
      && this._isAcceptedMobileSurfaceMove(payload);
    const traceGateAlreadyRecorded = this._inputTraceContext?.inputType === traceInputType
      && this._inputTraceContext?.gateRecorded === true;
    const canSend = this._canSendInput(type, action, payload, isAcceptedGestureMove);
    if (!traceGateAlreadyRecorded) {
      // Preserve the old no-lease fast path: collecting a rejection must not
      // initialize media state or otherwise alter the business gate.
      const effectiveGate = lease
        ? this.getEffectiveInputGate()
        : { allowed: false, blockedReasons: ['no-active-control'] };
      const gateAllowed = canSend && (type === 'command' || isMouseSafetyRelease || isAcceptedGestureMove
        ? true : effectiveGate.allowed === true);
      this._recordInputGate(traceInputType, action, {
        allowed: gateAllowed,
        blockedReasons: effectiveGate.blockedReasons,
      });
    }
    if (!canSend) return null;
    const connectionAttemptId = this._currentConnectionAttemptId();
    // Keep the v2 desktop-write envelope bounded: lease + current attempt +
    // type/action/payload + inputIds. The attempt is the authoritative media
    // scope used to correlate Signal/Host ACKs; it is not user content.
    const data = {
      type,
      action,
      payload,
      inputIds: [inputId || this._newInputId()],
      schemaVersion: 2,
      leaseId: lease.leaseId,
      leaseEpoch: lease.leaseEpoch,
      ...(connectionAttemptId ? { connectionAttemptId } : {}),
    };
    const reliableWrite = type !== 'mouse' || action !== 'move';
    if (reliableWrite && this._desktopWriteRecovery?.state === 'reacquire-required') return null;
    if (reliableWrite && this._reliableAckRecoveryPending && !isMouseSafetyRelease) return null;
    const nextSequence = reliableWrite ? this._desktopWriteSequence + 1 : null;
    if (reliableWrite) {
      // Reserve with the candidate envelope before committing a wire sequence.
      const bytes = inputSerializedBytes({...data, seq: nextSequence});
      if (!this._getInputBudget().reserve(data.inputIds[0], bytes)) {
        this._inputCapacityRejected(action);
        return null;
      }
      data.seq = nextSequence;
    }
    const dataChannel = typeof WebRTC !== 'undefined' ? WebRTC.inputChannel : null;
    const commitSequence = (transport, resetAckDataChannel = null) => {
      if (!reliableWrite) return;
      this._desktopWriteSequence = nextSequence;
      this._desktopWritePending.set(data.inputIds[0], {
        inputId: data.inputIds[0],
        seq: nextSequence,
        type,
        action,
        transport,
        dataChannel: transport === 'datachannel' ? dataChannel : null,
        ...(transport === 'socket' && type === 'mouse' && action === 'reset'
          ? { resetAckDataChannel } : {}),
        leaseId: data.leaseId,
        leaseEpoch: data.leaseEpoch,
        connectionAttemptId: this._currentConnectionAttemptId(),
        socket: this._currentInputSocket(),
        socketId: this._currentInputSocket()?.id || null,
        sentAt: performance.now(),
      });
      this._scheduleDesktopWriteDeadline();
    };
    let dataChannelAccepted = false;
    if (typeof WebRTC !== 'undefined' && typeof WebRTC.sendInput === 'function') {
      try {
        dataChannelAccepted = Boolean(WebRTC.sendInput(data));
      } catch (error) {
        this._recordInputTrace('transport-send', {
          inputType: traceInputType,
          action,
          transport: 'datachannel',
          accepted: false,
          inputIds: data.inputIds,
          seq: data.seq,
          leaseEpoch: data.leaseEpoch,
          connectionAttemptId,
          reliable: reliableWrite,
        });
        if (reliableWrite) this._getInputBudget().release(data.inputIds[0]);
        throw error;
      }
    }
    this._recordInputTrace('transport-send', {
      inputType: traceInputType,
      action,
      transport: 'datachannel',
      accepted: dataChannelAccepted,
      inputIds: data.inputIds,
      seq: data.seq,
      leaseEpoch: data.leaseEpoch,
      connectionAttemptId,
      reliable: reliableWrite,
    });
    if (dataChannelAccepted) {
      commitSequence('datachannel');
      this.recordLatency(data, 'datachannel');
      return data.inputIds[0];
    }
    const socket = (typeof WebRTC !== 'undefined' && WebRTC.socket) || this.socket;
    if (socket?.connected) {
      const resetAckDataChannel = type === 'mouse' && action === 'reset'
        ? this._getResetAckDataChannel() : null;
      try {
        socket.emit('input', data);
      } catch (error) {
        this._recordInputTrace('transport-send', {
          inputType: traceInputType,
          action,
          transport: 'socket',
          accepted: false,
          inputIds: data.inputIds,
          seq: data.seq,
          leaseEpoch: data.leaseEpoch,
          connectionAttemptId,
          reliable: reliableWrite,
        });
        if (reliableWrite) this._getInputBudget().release(data.inputIds[0]);
        throw error;
      }
      try {
        const viewerClockMs = performance.now();
        if (typeof LatencyMonitor !== 'undefined' && typeof WebRTC !== 'undefined'
            && data.leaseId === this.activeControlLease?.leaseId
            && data.leaseEpoch === this.activeControlLease?.leaseEpoch) {
          LatencyMonitor.observeControlledSend?.({
            inputId: data.inputIds?.length === 1 ? data.inputIds[0] : null,
            leaseId: data.leaseId, leaseEpoch: data.leaseEpoch,
            inputType: data.type, action: data.action, seq: data.seq ?? null,
          }, {
            viewerClockMs, scope: this.latencyScope(), streamId: WebRTC.currentFrameTraceIdentity().streamId,
            transport: 'socket', sendSource: socket, ackSource: socket, socketId: socket.id || null,
            pc: WebRTC.pc || null, live: WebRTC.captureControlledTransportSnapshot(),
          });
        }
      } catch (_) { /* Observation cannot change an accepted delivery. */ }
      this._recordInputTrace('transport-send', {
        inputType: traceInputType,
        action,
        transport: 'socket',
        accepted: true,
        inputIds: data.inputIds,
        seq: data.seq,
        leaseEpoch: data.leaseEpoch,
        connectionAttemptId,
        reliable: reliableWrite,
      });
      commitSequence('socket', resetAckDataChannel);
      this.recordLatency(data, 'socket');
      return data.inputIds[0];
    }
    this._recordInputTrace('transport-send', {
      inputType: traceInputType,
      action,
      transport: 'none',
      accepted: false,
      inputIds: data.inputIds,
      seq: data.seq,
      leaseEpoch: data.leaseEpoch,
      connectionAttemptId,
      reliable: reliableWrite,
    });
    if (reliableWrite) this._getInputBudget().release(data.inputIds[0]);
    return null;
  },

  sendInput(type, action, payload) {
    return this._sendInput(type, action, payload, null);
  },

  queueMouseMove(coords, surface = null) {
    const sourceSurface = surface || this._activePointerElement || this.videoElement;
    this._pendingMouseMove = {
      payload: { ...coords },
      surface: sourceSurface,
      signature: this.getSurfaceGeometrySignature(sourceSurface),
      generation: this._pointerLifecycleGeneration,
    };
    if (this._mouseMoveScheduled) return;
    this._mouseMoveScheduled = true;
    requestAnimationFrame(() => {
      this._mouseMoveScheduled = false;
      const pending = this._pendingMouseMove;
      this._pendingMouseMove = null;
      if (!pending) return;
      if (pending.generation !== this._pointerLifecycleGeneration) return;
      if (!this.validateQueuedMouseMoveGeometry(pending)) return;
      if (this._pendingMouseReset) return;
      // buttons===0 while we still track a local press: local desync — force reset.
      if (Number(pending.payload.buttons) === 0 && this._pressedMouseButtons.size > 0) {
        this.releasePointer('move-buttons-clear');
        return;
      }
      if (this.isActive) this.sendInput('mouse', 'move', pending.payload);
    });
  },

  getRelativeCoords(event, allowOutside = false) {
    const element = event.currentTarget || this.videoElement;
    const rect = this.refreshGeometry(element);
    const result = InputGeometry.mapClientPoint({ clientX: event.clientX, clientY: event.clientY, rect,
      sourceWidth: element.videoWidth || element.naturalWidth || rect.width, sourceHeight: element.videoHeight || element.naturalHeight || rect.height,
      objectFit: getComputedStyle(element).objectFit || 'contain' });
    return result.inside || allowOutside ? { relX: result.relX, relY: result.relY } : null;
  },

  getSurfaceGeometrySignature(surface, rect = null) {
    const box = rect || surface?.getBoundingClientRect?.();
    if (!surface || !box) return null;
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(surface) : (surface.style || {});
    const numberOr = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
    return {
      left: numberOr(box.left),
      top: numberOr(box.top),
      width: numberOr(box.width),
      height: numberOr(box.height),
      sourceWidth: numberOr(surface.videoWidth || surface.naturalWidth || box.width),
      sourceHeight: numberOr(surface.videoHeight || surface.naturalHeight || box.height),
      objectFit: String(style.objectFit || 'contain'),
      scale: String(style.scale || surface.style?.scale || 'none'),
    };
  },

  surfaceGeometryEqual(left, right) {
    if (!left || !right) return false;
    return ['left', 'top', 'width', 'height', 'sourceWidth', 'sourceHeight', 'objectFit', 'scale']
      .every((key) => left[key] === right[key]);
  },

  hasActiveSurfaceGesture(surface) {
    if (this._activePointerElement === surface) return true;
    const adapter = this._touchAdapters.get(surface);
    const snapshot = adapter?.getSnapshot?.();
    return Boolean(snapshot?.pointerCount || snapshot?.primaryActive || snapshot?.activeButton || snapshot?.wheelPending);
  },

  validateQueuedMouseMoveGeometry(pending) {
    const surface = pending?.surface;
    if (!surface?.getBoundingClientRect) return true;
    const rect = surface.getBoundingClientRect();
    const signature = this.getSurfaceGeometrySignature(surface, rect);
    if (this.surfaceGeometryEqual(pending.signature, signature)) return true;
    const remember = { element: surface, rect, signature };
    this._surfaceGeometryByElement.set(surface, remember);
    this._lastSurfaceGeometry = remember;
    if (this.hasActiveSurfaceGesture(surface)) {
      this._geometryAbortedPointerId = this._activePointerId;
      this.releasePointer('geometry-changed');
    } else {
      this._invalidatePointerLifecycle();
    }
    return false;
  },

  validateGeometry(element = null) {
    const surface = element || this._lastSurfaceGeometry?.element || this.videoElement;
    if (!surface?.getBoundingClientRect) return true;
    const rect = surface.getBoundingClientRect();
    const signature = this.getSurfaceGeometrySignature(surface, rect);
    const previous = this._surfaceGeometryByElement.get(surface)
      || (this._lastSurfaceGeometry?.element === surface ? this._lastSurfaceGeometry : null);
    const remember = { element: surface, rect, signature };
    if (!previous || previous.element !== surface || !this.hasActiveSurfaceGesture(surface)
      || this.surfaceGeometryEqual(previous.signature, signature)) {
      this._surfaceGeometryByElement.set(surface, remember);
      this._lastSurfaceGeometry = remember;
      return true;
    }
    // Save the new baseline before releasing so the next pointerdown can use
    // the current geometry without being rejected a second time.
    this._surfaceGeometryByElement.set(surface, remember);
    this._lastSurfaceGeometry = remember;
    this._geometryAbortedPointerId = this._activePointerId;
    this.releasePointer('geometry-changed');
    return false;
  },

  refreshGeometry(element = null) {
    const surface = element || this.videoElement;
    if (!surface?.getBoundingClientRect) return null;
    const rect = surface.getBoundingClientRect();
    const signature = this.getSurfaceGeometrySignature(surface, rect);
    const previous = this._surfaceGeometryByElement.get(surface)
      || (this._lastSurfaceGeometry?.element === surface ? this._lastSurfaceGeometry : null);
    const changedDuringGesture = previous?.element === surface
      && this.hasActiveSurfaceGesture(surface)
      && !this.surfaceGeometryEqual(previous.signature, signature);
    const remember = { element: surface, rect, signature };
    this._surfaceGeometryByElement.set(surface, remember);
    this._lastSurfaceGeometry = remember;
    if (changedDuringGesture) {
      this._geometryAbortedPointerId = this._activePointerId;
      this.releasePointer('geometry-changed');
    }
    return rect;
  },

  getMouseButton(button) { return ['left', 'middle', 'right'][button] || 'left'; },

  getPointerClickCount(event) {
    const at = Number.isFinite(Number(event.timeStamp)) ? Number(event.timeStamp) : Date.now();
    const x = Number(event.clientX || 0); const y = Number(event.clientY || 0);
    const double = this._lastPointerClickButton === event.button && at - this._lastPointerClickAt <= this._pointerDoubleClickWindowMs
      && Math.hypot(x - this._lastPointerClickClientX, y - this._lastPointerClickClientY) <= this._pointerDoubleClickDistancePx;
    this._lastPointerClickAt = at; this._lastPointerClickButton = event.button; this._lastPointerClickClientX = x; this._lastPointerClickClientY = y;
    return Number(event.detail) >= 2 || double ? 2 : 1;
  },

  _invalidatePointerLifecycle() {
    this._pointerLifecycleGeneration += 1;
    // Drop only this generation's slot. Its rAF/microtask may still run, but
    // the generation guard prevents it from touching a newer wheel schedule.
    this._pendingWheel = null;
    this._wheelScheduled = false;
    if (this._wheelTimer != null) clearTimeout(this._wheelTimer);
    this._wheelTimer = null;
  },

  _discardQueuedWheels() {
    this._invalidatePointerLifecycle();
    this._touchAdapters.forEach(adapter => adapter.discardPendingWheel?.());
  },

  releasePointer(reason = 'pointer-release') {
    this._invalidatePointerLifecycle();
    const wasPendingReset = this._pendingMouseReset;
    const wasSurfacePending = this._mobileSurfaceState === 'pending';
    let adapterResetIssued = false;
    this._touchAdapters.forEach((adapter) => { if (adapter.reset?.(reason)) adapterResetIssued = true; });
    const element = this._activePointerElement; const pointerId = this._activePointerId;
    if (element?.hasPointerCapture?.(pointerId)) element.releasePointerCapture(pointerId);
    const needsReset = this._pressedMouseButtons.size > 0 || this._pendingMouseReset;
    this._pressedMouseButtons.clear(); this._activePointerId = null; this._activePointerElement = null; this._pendingMouseMove = null;
    if (wasSurfacePending) this._markMobileSurfaceUncertain(reason);
    if (!needsReset || wasPendingReset || adapterResetIssued || this._pendingMouseReset) return null;
    const inputId = this._sendMobileSurfaceReset({ reason });
    this._pendingMouseReset = true;
    this._pendingMouseResetId = inputId || null;
    return inputId;
  },

  bindTouchAdapter(element) {
    if (!element || typeof TouchInputAdapter === 'undefined' || this._touchAdapters.has(element)) {
      return this._touchAdapters.get(element) || null;
    }
    let adapter;
    adapter = TouchInputAdapter.create({
      element,
      mapPoint: (event, allowOutside) => {
        const point = this.getRelativeCoords({
          currentTarget: element,
          clientX: event.clientX,
          clientY: event.clientY,
          pointerId: event.pointerId,
          timeStamp: event.timeStamp,
          button: event.button,
          buttons: event.buttons,
          pointerType: event.pointerType,
        }, allowOutside);
        if (point) this._lastTouchAdapter = adapter;
        return point;
      },
      sendMouse: (action, payload) => {
        if (action === 'wheel') return this.queueWheel(payload, { framed: true });
        const id = action === 'up'
          ? this._sendMobileSurfaceUp(payload)
          : action === 'reset'
            ? this._sendMobileSurfaceReset(payload)
            : this.sendInput('mouse', action, payload);
        if (action === 'reset') {
          this._pendingMouseReset = true;
          this._pendingMouseResetId = id || null;
        }
        return id;
      },
      isEnabled: () => this.isActive && !this._pendingMouseReset,
      getClickCount: (event) => this.getPointerClickCount(event),
      beforeGesture: () => this._isMobileEditingActionAllowed(),
      commitGesture: (send) => {
        let inputId = null;
        const accepted = this.runMobileEditingAction('context-change', () => {
          const result = send();
          inputId = result;
          return Boolean(result);
        });
        if (!accepted || !this._beginMobileSurfaceGesture(inputId)) return false;
        return true;
      },
      onTraceDomEvent: (meta) => this._beginInputTraceDom(
        meta?.inputType || 'pointer', meta?.action || 'down', meta?.phase || 'down', element,
        {
          focusKind: 'desktop',
          ...(meta?.action === 'up' ? { refreshEligibility: true } : {}),
          ...(meta?.action === 'up' ? { allowSurfacePending: true } : {}),
          ...(meta?.incidentEligible === false ? { incidentEligible: false } : {}),
        },
      ),
      onTraceEventEnd: (eventId) => {
        if (this._inputTraceContext?.eventId === eventId) this._inputTraceContext = null;
      },
      withTraceEvent: (eventId, send, options = {}) => this._withInputTraceEvent(eventId, send, options),
      validateGeometry: () => this.validateGeometry(element),
    });
    adapter.bind();
    this._touchAdapters.set(element, adapter);
    return adapter;
  },

  bindMouseEvents(element) {
    element.addEventListener('pointermove', (event) => {
      if (event.pointerType === 'touch') return;
      if (!this.isActive && this._pressedMouseButtons.size === 0) return;
      if (!this.validateGeometry(element)) return;
      const pointerGeneration = this._pointerLifecycleGeneration;
      const coords = this.getRelativeCoords(event, this._activePointerId === event.pointerId);
      if (coords && pointerGeneration === this._pointerLifecycleGeneration) {
        this._lastPointerCoords = coords;
        this.queueMouseMove({
          ...coords,
          // Host uses buttons===0 on move to clear a stuck pressed button when the
          // matching up was lost (DC drop / gate flip mid-gesture).
          buttons: Number.isFinite(Number(event.buttons)) ? Number(event.buttons) : 0,
        }, element);
      }
    });
    element.addEventListener('pointerdown', (event) => {
      // TouchInputAdapter is bound before this desktop listener and owns the
      // physical touch event, including deferred gesture callbacks.
      if (event.pointerType === 'touch') return;
      const eventId = this._beginInputTraceDom('pointer', 'down', 'down', event?.target || element);
      this._withInputTraceEvent(eventId, () => {
        const gate = this.getEffectiveInputGate();
        this._recordInputGate('pointer', 'down', gate);
        if (!gate.allowed) {
          event.preventDefault?.();
          return;
        }
        if (!this.isActive || this._pendingMouseReset) {
          event.preventDefault?.();
          return;
        }
        this._invalidatePointerLifecycle();
        this._geometryAbortedPointerId = null;
        event.preventDefault();
        if (!this._isDesktopInputActionAllowed()) return;
        this.focusDesktopSurface(element, 'surface-user');
        if (!this.validateGeometry(element)) return;
        const coords = this.getRelativeCoords(event); if (!coords) return;
        element.setPointerCapture?.(event.pointerId);
        const button = this.getMouseButton(event.button); const clickCount = this.getPointerClickCount(event);
        if (!this._sendMobileSurfaceDown({ ...coords, button, clickCount, buttons: Number(event.buttons) || 0 })) return;
        this._activePointerId = event.pointerId; this._activePointerElement = element; this._pressedMouseButtons.add(button); this._lastPointerCoords = coords; this._activePointerClickCount = clickCount;
      }, { clearAfter: true });
    });
    element.addEventListener('pointerup', (event) => {
      if (event.pointerType === 'touch') return;
      const button = this.getMouseButton(event.button);
      const trackedRelease = this._activePointerElement === element
        && this._activePointerId === event.pointerId
        && this._pressedMouseButtons.has(button);
      const traceOptions = trackedRelease
        ? { refreshEligibility: true, allowSurfacePending: true }
        : { incidentEligible: false };
      const eventId = this._beginInputTraceDom(
        'pointer', 'up', 'up', event?.target || element, traceOptions,
      );
      this._withInputTraceEvent(eventId, () => {
        if (this._geometryAbortedPointerId === event.pointerId) {
          this._geometryAbortedPointerId = null;
          return;
        }
        if (!trackedRelease) return;
        if (!this.validateGeometry(element)) return;
        this._recordInputGate('pointer', 'up', { allowed: true, blockedReasons: [] });
        event.preventDefault(); const coords = this.getRelativeCoords(event, true) || this._lastPointerCoords;
        // up/reset bypass isActive so a mid-gesture gate flip cannot leave Host dragging.
        const id = coords
          ? this._sendMobileSurfaceUp({
            ...coords,
            button,
            clickCount: this._activePointerClickCount,
            buttons: Number.isFinite(Number(event.buttons)) ? Number(event.buttons) : 0,
          })
          : null;
        this._pressedMouseButtons.delete(button);
        if (!id) {
          this._pendingMouseReset = true;
          const resetId = this._sendMobileSurfaceReset({ reason: 'pointer-up-failed' });
          this._pendingMouseResetId = resetId || null;
        }
        if (this._pressedMouseButtons.size === 0) { if (element.hasPointerCapture?.(event.pointerId)) element.releasePointerCapture(event.pointerId); this._activePointerId = null; this._activePointerElement = null; }
        this._invalidatePointerLifecycle();
      }, { clearAfter: true, ...traceOptions });
    });
    element.addEventListener('pointercancel', (event) => {
      if (event.pointerType === 'touch') return;
      this.releasePointer('pointer-cancel');
    });
    element.addEventListener('lostpointercapture', (event) => {
      if (event.pointerType === 'touch') return;
      if (this._pressedMouseButtons.size > 0 || this._pendingMouseReset) {
        this.releasePointer('lost-pointer-capture');
      }
    });
    element.addEventListener('wheel', (event) => {
      if (event.pointerType === 'touch' || event.sourceCapabilities?.firesTouchEvents) return;
      if (!this.isActive) return;
      event.preventDefault();
      if (!this.validateGeometry(element)) return;
      const coords = this.getRelativeCoords(event);
      if (!coords) return;
      this.queueWheel({
        ...coords,
        deltaX: Number(event.deltaX) || 0,
        deltaY: Number(event.deltaY) || 0,
      });
    }, { passive: false });
  },

  queueWheel(payload, { framed = false } = {}) {
    if (!this._canSendInput('mouse', 'wheel', payload)) return;
    if (!this._pendingWheel) {
      this._pendingWheel = {
        relX: payload.relX,
        relY: payload.relY,
        deltaX: 0,
        deltaY: 0,
      };
    }
    this._pendingWheel.relX = payload.relX;
    this._pendingWheel.relY = payload.relY;
    this._pendingWheel.deltaX += Number(payload.deltaX) || 0;
    this._pendingWheel.deltaY += Number(payload.deltaY) || 0;
    if (!Number.isFinite(this._pendingWheel.deltaX) || !Number.isFinite(this._pendingWheel.deltaY)
      || Math.abs(this._pendingWheel.deltaX) > Number.MAX_SAFE_INTEGER
      || Math.abs(this._pendingWheel.deltaY) > Number.MAX_SAFE_INTEGER) {
      this._pendingWheel = null;
      this._inputCapacityRejected();
      return;
    }
    return this._schedulePendingWheel(framed);
  },

  _wheelCapacityAvailable() {
    const budget = this._getInputBudget().snapshot();
    return budget.pendingCount < WHEEL_PENDING_LIMIT && budget.pendingBytes < WHEEL_PENDING_BYTE_LIMIT;
  },

  _schedulePendingWheel(framed = false) {
    // One unnumbered slot waits for either ledger's next ACK. Never resubmit
    // a delta after handing it to sendInput, even if delivery is uncertain.
    if (!this._pendingWheel || this._wheelScheduled || !this._wheelCapacityAvailable()) return;
    this._wheelScheduled = true;
    const wheelGeneration = this._pointerLifecycleGeneration;
    const flush = () => {
      if (wheelGeneration !== this._pointerLifecycleGeneration) return;
      const now = performance.now();
      const remaining = this._wheelLastFlushAt == null ? 0 : 16 - (now - this._wheelLastFlushAt);
      if (remaining > 0) { this._wheelTimer = setTimeout(flush, remaining); return; }
      this._wheelTimer = null;
      this._wheelScheduled = false;
      if (!this._wheelCapacityAvailable()) return;
      const wheel = this._pendingWheel;
      this._pendingWheel = null;
      if (!wheel || !this.isActive || this._pendingMouseReset) {
        if (wheel && this._pendingMouseReset) this._pendingWheel = wheel;
        return;
      }
      if (wheel.deltaX === 0 && wheel.deltaY === 0) return;
      this._wheelLastFlushAt = now;
      return this.sendInput('mouse', 'wheel', wheel);
    };
    if (framed) return flush(); // TouchInputAdapter already scheduled this frame.
    // rAF batches to the next frame; an extra microtask keeps same-tick callers
    // (and test doubles that invoke rAF synchronously) able to merge first.
    requestAnimationFrame(() => {
      Promise.resolve().then(flush);
    });
  },

  setupActionButtons() {
    const actions = {
      escape: { code: 'Escape' }, tab: { code: 'Tab' }, backspace: { code: 'Backspace' }, enter: { code: 'Enter' },
      up: { code: 'ArrowUp' }, down: { code: 'ArrowDown' }, left: { code: 'ArrowLeft' }, right: { code: 'ArrowRight' },
      copy: { code: 'KeyC', modifiers: { meta: true } }, paste: { code: 'KeyV', modifiers: { meta: true } }, cut: { code: 'KeyX', modifiers: { meta: true } },
      undo: { code: 'KeyZ', modifiers: { meta: true } }, selectAll: { code: 'KeyA', modifiers: { meta: true } }, save: { code: 'KeyS', modifiers: { meta: true } },
      find: { code: 'KeyF', modifiers: { meta: true } }, screenshot: { code: 'KeyA', modifiers: { meta: true, shift: true } }, switchInputMethod: { code: 'Space', modifiers: { ctrl: true } },
    };
    const virtualModifiers = new Set(['shift', 'ctrl', 'alt', 'meta']);
    document.querySelectorAll('.action-btn, [data-mobile-action]').forEach((button) => {
      if (this._mobileActionButtonListeners.has(button)) return;
      this._mobileActionButtonListeners.add(button);
      button.addEventListener('pointerdown', (event) => {
        const snapshot = this.mobileTextInputAdapter?.getSnapshot?.();
        if (snapshot?.shown) event.preventDefault?.();
      });
      button.addEventListener('click', (event) => {
        event.preventDefault();
        const action = button.dataset.action || button.dataset.mobileAction;
        const chord = actions[action];
        const traceAction = action === 'showDock' ? 'showDock'
          : action === 'rightClick' ? 'click'
            : chord || virtualModifiers.has(action) ? 'chord' : null;
        if (!traceAction) return;
        const eventId = this._beginInputTraceDom(
          'control', traceAction, 'input', button,
          { focusKind: 'other', remoteOperation: true },
        );
        const withRemoteTrace = (send) => this._withInputTraceEvent(eventId, send, {
          focusKind: 'other',
          remoteOperation: true,
          incidentEligible: this._traceIncidentEligible('other', { remoteOperation: true }),
          clearAfter: true,
        });
        withRemoteTrace(() => {
        if (virtualModifiers.has(action)) {
          const modifierName = action === 'control' ? 'ctrl' : action === 'command' ? 'meta' : action;
          const activeModifiers = this.keyboardController?.getSnapshot?.().virtualModifiers || [];
          const pressed = activeModifiers.includes(modifierName);
          if (!pressed && (button.disabled || !this.isActive || !this._isMobileEditingActionAllowed())) return;
          if (this.keyboardController?.setVirtualModifier(modifierName, !pressed)) {
            button.setAttribute?.('aria-pressed', String(!pressed));
          }
          return;
        }
        if (button.disabled) return;
        if (action === 'rightClick') {
          const adapter = this._lastTouchAdapter
            || this._touchAdapters.get(this.videoElement)
            || this._touchAdapters.get(document.getElementById('relayImage'));
          adapter?.clickButton('right', undefined, {
            eventId,
            focusKind: 'other',
            remoteOperation: true,
          });
          return;
        }
        if (action === 'showDock') { this.sendInput('command', 'showDock', {}); return; }
        if (!chord) return;
        const physical = {
          shiftKey: Boolean(event.shiftKey),
          ctrlKey: Boolean(event.ctrlKey),
          altKey: Boolean(event.altKey),
          metaKey: Boolean(event.metaKey),
        };
        const modifiers = {
          shift: Boolean(chord.modifiers?.shift || physical.shiftKey),
          ctrl: Boolean(chord.modifiers?.ctrl || physical.ctrlKey),
          alt: Boolean(chord.modifiers?.alt || physical.altKey),
          meta: Boolean(chord.modifiers?.meta || physical.metaKey),
        };
        const navigation = new Set(['Backspace', 'Enter', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
        if (this.mobileTextInputAdapter && navigation.has(chord.code)) {
          this.mobileTextInputAdapter.sendControlKey(chord.code, physical);
          this.updateMobileTextInputState(this.mobileTextInputAdapter.getSnapshot());
          return;
        }
        this.runMobileEditingAction('context-change', () => this.keyboardController?.sendChord({
          code: chord.code,
          modifiers,
        }) === true);
        this.updateMobileTextInputState(this.mobileTextInputAdapter?.getSnapshot());
        });
      });
    });
  },

  setupTextInput() {
    this.setupInputRecoveryUi();
    const modal = document.getElementById('textInputModal');
    const button = document.getElementById('textInputBtn');
    const input = document.getElementById('remoteTextInput');
    const submit = document.getElementById('textInputSubmitBtn');
    const cancel = document.getElementById('textInputCancelBtn');
    const mobileButton = document.getElementById('mobileTextInputBtn');
    const mobileDock = document.getElementById('mobileInputDock');
    const mobileInput = document.getElementById('mobileTextInput');
    const mobileRetryButton = document.getElementById('mobileInputRetryBtn');
    const mobileDiscardButton = document.getElementById('mobileInputDiscardBtn');
    let returnFocus = null;
    const isVisibleFocusable = (target) => {
      if (!target || target.isConnected === false || target.hidden || target.disabled) return false;
      for (let node = target; node; node = node.parentElement || node.parentNode) {
        const style = node.style || {};
        const ariaHidden = node.getAttribute?.('aria-hidden') === 'true';
        const inert = node.inert === true || node.hasAttribute?.('inert');
        if (node.hidden || node.disabled || node.classList?.contains?.('hidden') || ariaHidden || inert
          || style.display === 'none' || style.visibility === 'hidden') {
          return false;
        }
      }
      return typeof target.focus === 'function';
    };
    const isTextModalFlowFocus = (target) => target === modal || target === input
      || target === submit || target === cancel
      || Boolean(modal?.contains?.(target))
      || target?.closest?.('.modal') === modal;
    const isMobileFlowFocus = (target) => target === mobileInput || target === mobileButton
      || Boolean(mobileDock?.contains?.(target));
    const restoreReturnFocus = (target, wasInFlow) => {
      if (!wasInFlow || !isVisibleFocusable(target)) return false;
      target.focus();
      return document.activeElement === target;
    };
    const restoreMobileReturnFocus = (wasInMobileFlow = isMobileFlowFocus(document.activeElement)) => {
      const target = this._mobileTextReturnFocus;
      this._mobileTextReturnFocus = null;
      return restoreReturnFocus(target, wasInMobileFlow);
    };
    const close = () => {
      const wasInTextModalFlow = isTextModalFlowFocus(document.activeElement);
      modal?.classList?.add('hidden');
      if (modal) modal.hidden = true;
      if (input) input.value = '';
      const target = returnFocus;
      returnFocus = null;
      restoreReturnFocus(target, wasInTextModalFlow);
    };
    const commit = () => {
      const text = Array.from(input?.value || '').slice(0, 4096).join('');
      if (!text) return false;
      const accepted = this.runMobileEditingAction('context-change', () => (
        this._sendMobileText(text)
      ));
      if (accepted) close();
      return accepted;
    };
    const commitWithTrace = (event) => {
      const eventId = this._beginInputTraceDom(
        'text', 'text', 'input', event?.target || input,
        { focusKind: 'other', remoteOperation: true },
      );
      return this._withInputTraceEvent(eventId, () => commit(), {
        focusKind: 'other',
        remoteOperation: true,
        incidentEligible: this._traceIncidentEligible('other', { remoteOperation: true }),
        clearAfter: true,
      });
    };
    if (!this._mobileTextInputModalBound) {
      button?.addEventListener('pointerdown', (event) => event.preventDefault?.());
      submit?.addEventListener('pointerdown', (event) => event.preventDefault?.());
      cancel?.addEventListener('pointerdown', (event) => event.preventDefault?.());
      button?.addEventListener('click', (event) => {
        event.preventDefault();
        if (!this._isMobileEditingActionAllowed()) return;
        returnFocus = document.activeElement || button;
        modal?.classList?.remove('hidden');
        if (modal) modal.hidden = false;
        input?.focus();
      });
      submit?.addEventListener('click', (event) => {
        event.preventDefault();
        commitWithTrace(event);
      });
      cancel?.addEventListener('click', (event) => { event.preventDefault(); close(); });
      input?.addEventListener('compositionend', (event) => commitWithTrace(event));
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && modal && !modal.classList.contains('hidden')) {
          event.preventDefault();
          close();
        }
      }, true);
      this._mobileTextInputModalBound = true;
    }

    if (!this.mobileTextInputAdapter && mobileInput && typeof MobileTextInput !== 'undefined') {
      this.mobileTextInputAdapter = MobileTextInput.create({
        element: mobileInput,
        sendText: (text) => this._sendMobileText(text),
        sendKey: (key, modifiers = {}) => this._sendMobileKey(key, modifiers),
        hasVirtualModifiers: () => (this.keyboardController?.getSnapshot()?.virtualModifiers || []).length > 0,
        releaseTrackedKey: (event) => this.keyboardController?.handleDomEvent(event) === true,
        isEnabled: () => this._viewportInputSupported
          && this.isActive && this.keyboardController?.getSnapshot().state === 'READY',
        isDeliverySettled: () => {
          const snapshot = this.keyboardTransport?.getSnapshot?.() || {};
          return snapshot.state === 'ready' && snapshot.pendingCount === 0;
        },
        isSurfaceSettled: () => this._mobileSurfaceState === 'settled',
        onStateChange: (snapshot) => this.updateMobileTextInputState(snapshot),
        onTraceDomEvent: (meta) => this._beginInputTraceDom(
          meta?.inputType || 'text', meta?.action || 'text', meta?.phase || 'input',
          mobileInput, { focusKind: 'mobile-text' },
        ),
        onTraceGate: (meta) => this._recordInputTrace('gate', {
          inputType: meta?.inputType || 'text',
          action: meta?.action || 'text',
          accepted: meta?.accepted === true,
          reason: meta?.reason,
          eventId: meta?.eventId,
          focusKind: 'mobile-text',
          visibility: this._traceVisibility(),
        }),
        onTraceEventEnd: (eventId) => {
          if (this._inputTraceContext?.eventId === eventId) this._inputTraceContext = null;
        },
        withTraceEvent: (eventId, send, options = {}) => this._withInputTraceEvent(eventId, send, options),
        refreshViewport: () => {
          if (typeof ChromeLayout !== 'undefined') ChromeLayout.recalculate?.();
        },
      });
      this.mobileTextInputAdapter.attach();
      mobileInput.addEventListener('compositionend', () => {
        if (this._transportContextRecoveryPending) this._maybeAutoRecover('compositionend');
      });
      this._syncMobileTextTransport();
    }
    if (!this._mobileTextInputUiBound) {
      mobileRetryButton?.addEventListener('pointerdown', (event) => event.preventDefault?.());
      mobileDiscardButton?.addEventListener('pointerdown', (event) => event.preventDefault?.());
      mobileRetryButton?.addEventListener('click', (event) => {
        event.preventDefault();
        this.mobileTextInputAdapter?.retryPending();
        this.updateMobileTextInputState(this.mobileTextInputAdapter?.getSnapshot());
      });
      mobileDiscardButton?.addEventListener('click', (event) => {
        event.preventDefault();
        this._resetMobileSurfaceContext();
        this.mobileTextInputAdapter?.discardPending();
        this.updateMobileTextInputState(this.mobileTextInputAdapter?.getSnapshot());
      });
      this._mobileTextInputUiBound = true;
    }
    if (mobileButton && !this._mobileTextInputToggleBound) {
      mobileButton.addEventListener('click', (event) => {
        event.preventDefault();
        if (!this.isActive) return;
        if (this.mobileTextInputAdapter?.getSnapshot().shown) {
          if (mobileDock) mobileDock.hidden = true;
          document.body?.classList?.remove?.('mobile-input-visible');
          mobileButton.setAttribute?.('aria-pressed', 'false');
          const wasInMobileFlow = isMobileFlowFocus(document.activeElement);
          this.mobileTextInputAdapter.hide();
          restoreMobileReturnFocus(wasInMobileFlow);
          return;
        }
        const active = document.activeElement;
        this._mobileTextReturnFocus = active === mobileButton ? this.videoElement : active;
        if (mobileDock) mobileDock.hidden = false;
        document.body?.classList?.add?.('mobile-input-visible');
        mobileButton.setAttribute?.('aria-pressed', 'true');
        this.mobileTextInputAdapter?.show();
      });
      this._mobileTextInputToggleBound = true;
    }
    this.updateMobileTextInputButton();
    this.updateMobileTextInputState(this.mobileTextInputAdapter?.getSnapshot());
  },
};

// Input is declared with a top-level const for source-mode safety. Publish the
// same object on the classic-script global so diagnostic-core can inspect the
// live lease/active gate without creating a second owner.
if (typeof globalThis !== 'undefined') globalThis.Input = Input;
if (typeof window !== 'undefined') window.Input = Input;

if (typeof module === 'object' && module.exports) module.exports = { createInputBudget };

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => {
  const video = document.getElementById('remoteVideo');
  if (!video) return;
  Input.videoElement = video;
  Input.init();
});
