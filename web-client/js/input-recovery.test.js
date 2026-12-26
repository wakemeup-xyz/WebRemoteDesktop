const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function makeTarget(extra = {}) {
  const handlers = new Map();
  const classes = new Set();
  const target = {
    handlers,
    style: {},
    dataset: {},
    hidden: false,
    disabled: false,
    isConnected: true,
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    tagName: 'DIV',
    videoWidth: 800,
    videoHeight: 600,
    classList: {
      add(...names) { names.forEach((name) => classes.add(name)); },
      remove(...names) { names.forEach((name) => classes.delete(name)); },
      contains(name) { return classes.has(name); },
      toggle(name, force) {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
    },
    addEventListener(type, handler) {
      if (!handlers.has(type)) handlers.set(type, []);
      handlers.get(type).push(handler);
    },
    removeEventListener(type, handler) {
      const list = handlers.get(type) || [];
      handlers.set(type, list.filter((item) => item !== handler));
    },
    dispatch(type, fields = {}) {
      const event = { type, target: target, currentTarget: target,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; }, ...fields };
      for (const handler of [...(handlers.get(type) || [])]) handler(event);
      return event;
    },
    focus() { this.ownerDocument.activeElement = this; },
    blur() {
      if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    },
    setAttribute() {},
    removeAttribute() {},
    matches() { return false; },
    closest() { return null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600 }; },
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture() { return false; },
    ...extra,
  };
  return target;
}

function loadRecoveryFixture({ touchPoints = 0, channels = 'both', onIncident = () => {}, latency = false,
  requestFrame = callback => callback() } = {}) {
  let now = 1000;
  let nextTimerId = 0;
  const timers = new Map();
  const sent = [];
  const elements = new Map();
  const documentListeners = new Map();
  const windowListeners = new Map();
  const addListener = (map, type, handler) => {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(handler);
  };
  const dispatch = (map, type, fields = {}) => {
    const event = { type, target: null, currentTarget: null,
      preventDefault() { this.defaultPrevented = true; }, ...fields };
    for (const handler of [...(map.get(type) || [])]) handler(event);
    return event;
  };
  const video = makeTarget({ tagName: 'VIDEO' });
  const body = makeTarget();
  const document = {
    hidden: false,
    activeElement: null,
    body,
    documentElement: {},
    addEventListener(type, handler) { addListener(documentListeners, type, handler); },
    dispatch(type, fields = {}) { return dispatch(documentListeners, type, fields); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getElementById(id) {
      if (!elements.has(id)) {
        const element = makeTarget({
          ownerDocument: document,
          tagName: id === 'mobileTextInput' ? 'TEXTAREA' : 'BUTTON',
          hidden: id === 'mobileInputDock' || id === 'mobileTextInputBtn',
        });
        elements.set(id, element);
      }
      return elements.get(id);
    },
  };
  video.ownerDocument = document;
  elements.set('remoteVideo', video);
  const window = {
    addEventListener(type, handler) { addListener(windowListeners, type, handler); },
    location: { origin: 'http://offline.invalid' },
    dispatch(type, fields = {}) { return dispatch(windowListeners, type, fields); },
  };
  window.document = document;
  window.window = window;
  class FixtureDate extends Date {
    static now() { return now; }
  }
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    Date: FixtureDate,
    document,
    window,
    navigator: { platform: 'MacIntel', userAgent: 'input-recovery-test', maxTouchPoints: touchPoints },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    performance: { now: () => now },
    getComputedStyle: () => ({ objectFit: 'contain' }),
    requestAnimationFrame: requestFrame,
    setTimeout(callback, delay = 0) {
      const id = ++nextTimerId;
      timers.set(id, { callback, due: now + Number(delay || 0) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval() { return ++nextTimerId; },
    clearInterval() {},
  });
  context.globalThis = context;
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'input-trace.js'), 'utf8'), context);
  const trace = context.InputTrace.create({
    now: () => now,
    hashInputIds: null,
    setTimeoutFn: context.setTimeout,
    clearTimeoutFn: context.clearTimeout,
    onIncident,
  });
  context.Diagnostic = {
    recordInputTrace(stage, meta) { return trace.record(stage, meta); },
    getInputTraceSnapshot() { return trace.snapshot(); },
  };
  if (latency) {
    vm.runInContext(`${fs.readFileSync(path.join(__dirname, 'latency-monitor.js'), 'utf8')}\nglobalThis.__LatencyMonitor = LatencyMonitor;`, context);
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'input-geometry.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'touch-input-adapter.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'keyboard-transport.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'remote-keyboard-controller.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'mobile-text-input.js'), 'utf8'), context);
  for (const filename of ['media-activity-controller.js', 'media-activity-lifecycle.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, filename), 'utf8'), context);
    const exportName = filename === 'media-activity-controller.js'
      ? 'MediaActivityController' : 'MediaActivityLifecycle';
    context[exportName] = context.window[exportName];
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'media-activity-runtime.js'), 'utf8'), context);
  vm.runInContext(`${fs.readFileSync(path.join(__dirname, 'webrtc.js'), 'utf8')}
globalThis.__WebRTC = WebRTC;`, context);
  vm.runInContext(`${fs.readFileSync(path.join(__dirname, 'input.js'), 'utf8')}
globalThis.__Input = Input;`, context);

  const WebRTC = context.__WebRTC;
  const Input = context.__Input;
  WebRTC.socket = {
    connected: channels !== 'none' && channels !== 'dc',
    emit(event, payload) { sent.push({ event, payload }); },
  };
  WebRTC.inputChannel = channels === 'socket' || channels === 'none'
    ? null
    : { readyState: 'open', bufferedAmount: 0,
      send(json) { sent.push({ event: 'dc', payload: JSON.parse(json) }); } };
  WebRTC.inputMoveChannel = WebRTC.inputChannel;
  WebRTC.controlState = { state: 'ACTIVE', controller: true,
    lease: { leaseId: 'recovery-lease-0001', leaseEpoch: 7 }, hostOnline: true };
  WebRTC.networkMode = 'direct';
  WebRTC.currentConnectionAttemptId = 'recovery-attempt-1';
  WebRTC.connectionAttemptSequence = 1;
  WebRTC._mediaReadyConnectionAttemptId = WebRTC.currentConnectionAttemptId;
  WebRTC.uiPhase = 'connected';
  WebRTC.hasPaintedFrame = true;
  Input.videoElement = video;
  Input.setControlLease(WebRTC.controlState.lease);
  Input.setupEventListeners();
  Input.setupTextInput();
  WebRTC.bindControlLifecycle();
  Input.setActive(true);

  function advance(ms) {
    now += ms;
    let ran = true;
    while (ran) {
      ran = false;
      for (const [id, timer] of [...timers]) {
        if (timer.due <= now) {
          timers.delete(id);
          timer.callback();
          ran = true;
        }
      }
    }
  }
  function ack(payload, overrides = {}) {
    const ackPayload = {
      schemaVersion: 2,
      inputType: payload.type,
      inputIds: payload.inputIds,
      leaseEpoch: payload.leaseEpoch,
      appliedSeq: payload.seq,
      status: 'applied',
      ...overrides,
    };
    if (payload.type === 'keyboard') return Input.acceptKeyboardAck(ackPayload);
    return Input.acceptMouseAck(ackPayload);
  }
  function writes() {
    return sent.filter(({ event, payload }) => (event === 'dc' || event === 'input')
      && ['mouse', 'keyboard'].includes(payload?.type)).map(({ payload }) => payload);
  }
  function pointer(type, fields = {}) {
    return video.dispatch(type, {
      pointerType: 'mouse', pointerId: 1, button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      clientX: 400, clientY: 300, timeStamp: now, ...fields,
    });
  }
  function keydown(fields = {}) {
    return dispatch(documentListeners, 'keydown', {
      target: video, code: 'KeyA', key: 'a', repeat: false, location: 0,
      ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
      isComposing: false, getModifierState() { return false; }, ...fields,
    });
  }
  function keyup(fields = {}) {
    return dispatch(documentListeners, 'keyup', {
      target: video, code: 'KeyA', key: 'a', repeat: false, location: 0,
      ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
      isComposing: false, getModifierState() { return false; }, ...fields,
    });
  }
  function blur() { return dispatch(windowListeners, 'blur'); }
  function resume() {
    document.hidden = false;
    window.dispatch('pageshow');
    document.dispatch('visibilitychange');
  }
  function setDataChannelOpen(open) {
    if (WebRTC.inputChannel) WebRTC.inputChannel.readyState = open ? 'open' : 'closed';
  }
  function latestMediaRequest(state) {
    const request = [...sent].reverse().find(({ event, payload }) => (
      event === 'media-activity-change' && payload?.state === state
    ));
    if (!request) return null;
    WebRTC.handleMediaActivityAck({
      state,
      generation: request.payload.generation,
      connectionAttemptId: request.payload.connectionAttemptId,
      applied: true,
    });
    return request.payload;
  }
  function freshFrame() {
    const nextFrame = (Number(WebRTC._videoFrameSeq) || 0) + 1;
    return WebRTC.noteMediaRenderedFrame({
      source: 'video-callback',
      frameSeq: nextFrame,
      connectionAttemptId: WebRTC.currentConnectionAttemptId,
    });
  }
  function suspendAndResume() {
    document.hidden = true;
    document.dispatch('visibilitychange');
    window.dispatch('pagehide');
    const suspended = latestMediaRequest('suspended');
    window.dispatch('pageshow');
    document.hidden = false;
    document.dispatch('visibilitychange');
    const active = latestMediaRequest('active');
    if (active) freshFrame();
    return { suspended, active };
  }

  return {
    Input, WebRTC, LatencyMonitor: context.__LatencyMonitor,
    context, document, window, video, elements, sent, timers, documentListeners, windowListeners,
    advance, ack, writes, inputs: writes, pointer, keydown, keyup, blur, resume, trace,
    setDataChannelOpen, latestMediaRequest, freshFrame, suspendAndResume,
    setNow(value) { now = value; },
  };
}

function resetAckMirrorFixture({ socketId = 'reset-mirror-socket' } = {}) {
  const h = loadRecoveryFixture({ latency: true });
  h.WebRTC.socket.id = socketId;
  h.WebRTC.pc = { connectionState: 'connected' };
  h.WebRTC.bindInputChannelCallbacks();
  const channel = h.WebRTC.inputChannel;
  h.Input._markMobileSurfaceUncertain('reset-mirror-test');
  assert.equal(h.Input.requestInputRecovery({ source: 'user' }), true);
  const resets = h.inputs().filter(p => p.action === 'reset');
  assert.equal(resets.length, 2);
  assert.equal(h.sent.filter(e => e.event === 'dc' && e.payload?.action === 'reset').length, 0);
  return { ...h, channel, resets };
}

function mirrorResetPacket(payload, overrides = {}) {
  return { type: 'input_ack', resetAckMirrorVersion: 1, schemaVersion: 2,
    inputType: payload.type, inputIds: [...payload.inputIds], leaseEpoch: payload.leaseEpoch,
    appliedSeq: payload.seq, status: 'applied', transport: 'socket',
    ...(payload.type === 'keyboard' ? { pressedKeyCount: 0, modifierMask: 0 } : {}), ...overrides };
}

test('recovery blocks an untracked pointer up without numbering it', () => {
  const h = resetAckMirrorFixture();
  h.pointer('pointerdown');
  h.pointer('pointerup');
  assert.equal(h.inputs().length, 2);
  h.resets.forEach(reset => h.ack(reset));
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
});

test('a later write gap preserves the exact in-flight reset ACK bound', () => {
  const h = resetAckMirrorFixture();
  const mouse = h.resets.find(p => p.type === 'mouse');
  const keyboard = h.resets.find(p => p.type === 'keyboard');
  const id = h.Input.sendInput('mouse', 'up', { relX: .5, relY: .5, button: 'left', buttons: 0 });
  assert.ok(id);
  const up = h.inputs().at(-1);
  assert.equal(h.ack(up, { status: 'sequence-gap', appliedSeq: 0 }).status, 'sequence-gap');
  assert.equal(h.ack(mouse, { appliedSeq: up.seq }).status, 'stale');
  assert.equal(h.ack(mouse).status, 'applied');
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  h.ack(keyboard);
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
  assert.equal(h.ack(mouse).status, 'stale');
});

test('real Input and WebRTC finish both Socket reset barriers from current DC mirrors once', () => {
  const h = resetAckMirrorFixture();
  const before = h.LatencyMonitor.snapshot();
  assert.equal(before.outcomes.sent, 2);
  h.advance(100);
  for (const reset of h.resets) {
    h.channel.onmessage({ data: JSON.stringify(mirrorResetPacket(reset)) });
  }
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered');
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
  assert.equal(h.Input.keyboardTransport.getSnapshot().pendingCount, 0);
  assert.equal(h.Input._desktopWritePending.size, 0);
  const after = h.LatencyMonitor.snapshot();
  assert.equal(after.outcomes.acked, 2);
  assert.equal(after.metrics.inputAckRttMs.count, 2);
  assert.equal(after.metrics.inputAckRttMs.last, 100);
  assert.equal(after.metrics.inputToVisibleEffectMs.count, 0);
  const ledger = moveReliableLedger(h);
  for (const reset of h.resets) {
    const original = mirrorResetPacket(reset); delete original.resetAckMirrorVersion;
    h.WebRTC.acceptObservedInputAck(original, { transport: 'socket', socket: h.WebRTC.socket });
    h.channel.onmessage({ data: JSON.stringify(mirrorResetPacket(reset)) });
  }
  assert.deepEqual(moveReliableLedger(h), ledger);
  assert.deepEqual(h.LatencyMonitor.snapshot(), after);
  assert.equal(h.inputs().length, 2);
});

test('mouse reset first success consumes both ACK sources while its dual barrier record stays pending', () => {
  for (const winner of ['socket', 'datachannel']) {
    const h = resetAckMirrorFixture();
    const mouse = h.resets.find(p => p.type === 'mouse');
    const keyboard = h.resets.find(p => p.type === 'keyboard');
    const ack = mirrorResetPacket(mouse);
    h.advance(100);
    h.WebRTC.acceptObservedInputAck(ack, winner === 'socket'
      ? { transport: 'socket', socket: h.WebRTC.socket }
      : { transport: 'datachannel', dataChannel: h.channel });
    assert.equal(h.Input.getDiagnosticState().recovery.state, 'waiting');
    assert.equal(h.Input._desktopWritePending.has(mouse.inputIds[0]), true);
    assert.equal(h.LatencyMonitor.snapshot().outcomes.acked, 1);
    const ledger = moveReliableLedger(h), latency = h.LatencyMonitor.snapshot();
    h.WebRTC.acceptObservedInputAck(ack, { transport: 'socket', socket: h.WebRTC.socket });
    h.channel.onmessage({ data: JSON.stringify(ack) });
    assert.deepEqual(moveReliableLedger(h), ledger, winner);
    assert.deepEqual(h.LatencyMonitor.snapshot(), latency, winner);
    h.channel.onmessage({ data: JSON.stringify(mirrorResetPacket(keyboard, { status: 'duplicate' })) });
    assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered');
    assert.equal(h.LatencyMonitor.snapshot().outcomes.acked, 2);
    assert.equal(h.inputs().length, 2);
  }
});

test('keyboard DC reset ACK waits for mouse Socket fallback before dual recovery completes', () => {
  const h = resetAckMirrorFixture();
  const keyboard = h.resets.find(p => p.type === 'keyboard');
  const mouse = h.resets.find(p => p.type === 'mouse');
  h.advance(100);
  h.channel.onmessage({ data: JSON.stringify(mirrorResetPacket(keyboard)) });
  assert.equal(h.Input.keyboardTransport.getSnapshot().pendingCount, 0);
  assert.equal(h.Input._desktopWritePending.has(mouse.inputIds[0]), true);
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'waiting');
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  assert.equal(h.LatencyMonitor.snapshot().outcomes.acked, 1);
  const waitingLedger = moveReliableLedger(h), waitingLatency = h.LatencyMonitor.snapshot();
  const keyboardSocketAck = mirrorResetPacket(keyboard); delete keyboardSocketAck.resetAckMirrorVersion;
  h.WebRTC.acceptObservedInputAck(keyboardSocketAck, { transport: 'socket', socket: h.WebRTC.socket });
  h.channel.onmessage({ data: JSON.stringify(mirrorResetPacket(keyboard)) });
  assert.deepEqual(moveReliableLedger(h), waitingLedger);
  assert.deepEqual(h.LatencyMonitor.snapshot(), waitingLatency);
  h.advance(40);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  const mouseSocketAck = mirrorResetPacket(mouse); delete mouseSocketAck.resetAckMirrorVersion;
  h.WebRTC.acceptObservedInputAck(mouseSocketAck, { transport: 'socket', socket: h.WebRTC.socket });
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered');
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
  assert.equal(h.Input._desktopWritePending.size, 0);
  const recoveredLedger = moveReliableLedger(h), recoveredLatency = h.LatencyMonitor.snapshot();
  assert.equal(recoveredLatency.outcomes.acked, 2);
  assert.equal(recoveredLatency.metrics.inputAckRttMs.last, 140);
  h.WebRTC.acceptObservedInputAck(mouseSocketAck, { transport: 'socket', socket: h.WebRTC.socket });
  h.channel.onmessage({ data: JSON.stringify(mirrorResetPacket(mouse)) });
  h.channel.onmessage({ data: JSON.stringify(mirrorResetPacket(keyboard)) });
  assert.deepEqual(moveReliableLedger(h), recoveredLedger);
  assert.deepEqual(h.LatencyMonitor.snapshot(), recoveredLatency);
  assert.equal(h.inputs().length, 2);
});

const resetAckMirrorVetoes = {
  'missing marker': (_h, ack) => { delete ack.resetAckMirrorVersion; },
  'wrong marker': (_h, ack) => { ack.resetAckMirrorVersion = '1'; },
  'negative status': (_h, ack) => { ack.status = 'execution-failed'; },
  'wrong type': (_h, ack) => { ack.inputType = ack.inputType === 'mouse' ? 'keyboard' : 'mouse'; },
  'wrong ID': (_h, ack) => { ack.inputIds = ['different-input']; },
  'multiple IDs': (_h, ack) => { ack.inputIds.push('different-input'); },
  'wrong epoch': (_h, ack) => { ack.leaseEpoch += 1; },
  'new active lease': (h) => {
    h.Input.setControlLease({ leaseId: 'replacement-lease', leaseEpoch: 8 });
  },
  'older seq': (_h, ack) => { ack.appliedSeq -= 1; },
  'future seq': (_h, ack) => { ack.appliedSeq += 1; },
  'old attempt': (h) => { h.WebRTC.currentConnectionAttemptId = 'replacement-attempt'; },
  'same Socket with new id': (h) => { h.WebRTC.socket.id = 'replacement-id'; },
  'replacement Socket': (h) => { h.WebRTC.socket = { ...h.WebRTC.socket }; },
  'retired DC': (h) => { h.WebRTC._inputChannelOwner.retired = true; },
  'old DC after replacement': (h) => { h.WebRTC.inputChannel = { readyState: 'open' }; },
  'new DC after replacement': (h) => { h.WebRTC.inputChannel = { readyState: 'open' }; return h.WebRTC.inputChannel; },
  'closed DC': (h) => { h.channel.readyState = 'closed'; },
  'quarantined DC': (h) => { h.WebRTC._quarantinedInputChannel = h.channel; },
  'connecting PC': (h) => { h.WebRTC.pc.connectionState = 'connecting'; },
  'replacement PC': (h) => { h.WebRTC.pc = { connectionState: 'connected' }; },
  'throwing PC state getter': (h) => {
    Object.defineProperty(h.WebRTC.pc, 'connectionState', { get() { throw new Error('optional observer'); } });
  },
};
for (const type of ['mouse', 'keyboard']) {
  for (const [reason, mutate] of Object.entries(resetAckMirrorVetoes)) {
    test(`real Input ${type} reset mirror rejects ${reason} without advancing ledger or metrics`, () => {
      const h = resetAckMirrorFixture();
      const reset = h.resets.find(p => p.type === type), ack = mirrorResetPacket(reset);
      const source = mutate(h, ack) || h.channel;
      const ledger = moveReliableLedger(h), before = h.LatencyMonitor.snapshot();
      h.WebRTC.acceptObservedInputAck(ack, { transport: 'datachannel', dataChannel: source });
      assert.deepEqual(moveReliableLedger(h), ledger);
      assert.deepEqual(h.LatencyMonitor.snapshot(), before);
      assert.equal(h.inputs().length, 2);
    });
  }
}

test('Socket reset fallback still completes after optional DC source becomes unavailable', () => {
  const h = resetAckMirrorFixture();
  h.WebRTC.inputChannel = null;
  h.advance(200);
  for (const reset of h.resets) {
    const ack = mirrorResetPacket(reset); delete ack.resetAckMirrorVersion;
    h.WebRTC.acceptObservedInputAck(ack, { transport: 'socket', socket: h.WebRTC.socket });
  }
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered');
  assert.equal(h.LatencyMonitor.snapshot().outcomes.acked, 2);
  assert.equal(h.inputs().length, 2);
});

test('reset DC mirrors require a known original Socket id but preserve Socket fallback', () => {
  const h = resetAckMirrorFixture({ socketId: '' });
  for (const reset of h.resets) {
    h.channel.onmessage({ data: JSON.stringify(mirrorResetPacket(reset)) });
  }
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'waiting');
  assert.equal(h.LatencyMonitor.snapshot().outcomes.acked, 0);
  h.resets.forEach(p => h.ack(p));
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered');
});

test('a channel becoming healthy only after Socket reset send cannot retroactively own its mirror', () => {
  const h = loadRecoveryFixture({ latency: true, channels: 'socket' });
  h.WebRTC.socket.id = 'reset-mirror-socket';
  h.WebRTC.pc = { connectionState: 'connected' };
  h.Input._markMobileSurfaceUncertain('late-channel');
  assert.equal(h.Input.requestInputRecovery({ source: 'user' }), true);
  const resets = h.inputs().filter(p => p.action === 'reset');
  h.WebRTC.inputChannel = { readyState: 'open' };
  h.WebRTC.inputMoveChannel = h.WebRTC.inputChannel;
  h.WebRTC.bindInputChannelCallbacks();
  for (const reset of resets) {
    h.WebRTC.inputChannel.onmessage({ data: JSON.stringify(mirrorResetPacket(reset)) });
  }
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'waiting');
  assert.equal(h.LatencyMonitor.snapshot().outcomes.acked, 0);
  resets.forEach(p => h.ack(p));
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered');
});

test('ordinary Socket mouse write cannot borrow a reset mirror source', () => {
  const h = loadRecoveryFixture({ latency: true });
  h.WebRTC.socket.id = 'reset-mirror-socket';
  h.WebRTC.pc = { connectionState: 'connected' };
  h.WebRTC.bindInputChannelCallbacks();
  h.WebRTC.sendInput = () => false;
  const id = h.Input.sendInput('mouse', 'down', { button: 'left' });
  const write = h.inputs().find(p => p.inputIds.includes(id));
  assert.ok(write);
  const before = moveReliableLedger(h), latency = h.LatencyMonitor.snapshot();
  h.WebRTC.acceptObservedInputAck(mirrorResetPacket(write),
    { transport: 'datachannel', dataChannel: h.WebRTC.inputChannel });
  assert.deepEqual(moveReliableLedger(h), before);
  assert.deepEqual(h.LatencyMonitor.snapshot(), latency);
});

test('recovery fixture records real gate, send, ACK-timeout, and lifecycle decisions', () => {
  const h = loadRecoveryFixture();
  h.pointer('pointerdown');
  h.pointer('pointerup');
  h.advance(3001);

  const snapshot = h.trace.snapshot();
  const stages = new Set(snapshot.events.map(({ stage }) => stage));
  assert.equal(stages.has('dom-received'), true);
  assert.equal(stages.has('gate'), true);
  assert.equal(stages.has('transport-send'), true);
  assert.equal(stages.has('ack-timeout'), true);
  assert.equal(stages.has('lifecycle'), true);
  assert.equal(JSON.stringify(snapshot).includes('recovery-lease-0001'), false);
  assert.equal(JSON.stringify(snapshot).includes('relX'), false);
  assert.equal(JSON.stringify(snapshot).includes('relY'), false);
});

test('repeated unchanged activity callbacks keep one lifecycle observation while state changes remain visible', () => {
  const h = loadRecoveryFixture();
  const lifecycleCount = () => h.trace.snapshot().events.filter(({ stage }) => stage === 'lifecycle').length;
  const before = lifecycleCount();

  h.pointer('pointerdown');
  h.pointer('pointerup');
  h.writes().filter((payload) => payload.type === 'mouse').forEach((payload) => h.ack(payload));
  const domBeforeFrames = h.trace.snapshot().events
    .filter(({ stage }) => stage === 'dom-received').map(({ eventId }) => eventId);
  assert.ok(domBeforeFrames.length >= 2, 'real click must establish DOM history before readiness callbacks');

  h.Input.setActive(true, { reason: 'window-focus' });
  const firstObservation = lifecycleCount();
  h.WebRTC.markMediaAttemptReady('recovery-attempt-1');
  const firstFrameObservation = lifecycleCount();
  for (let index = 0; index < 99; index += 1) h.WebRTC.markMediaAttemptReady('recovery-attempt-1');
  assert.equal(lifecycleCount(), firstFrameObservation, 'unchanged readiness must not flood lifecycle traces');
  assert.equal(h.Input.isActive, true);
  assert.deepEqual(
    h.trace.snapshot().events.filter(({ stage }) => stage === 'dom-received').map(({ eventId }) => eventId),
    domBeforeFrames,
    'readiness callbacks must not evict the prior DOM observations',
  );

  h.Input.setActive(true, { reason: 'resume' });
  assert.equal(lifecycleCount(), firstFrameObservation + 1, 'a changed lifecycle reason remains observable');
  h.WebRTC.currentConnectionAttemptId = 'recovery-attempt-2';
  h.Input.setActive(true, { reason: 'resume' });
  assert.equal(lifecycleCount(), firstFrameObservation + 2, 'a new attempt remains observable');
  h.Input.setActive(false, { reason: 'page-hidden', resetKeyboard: false });
  const parked = lifecycleCount();
  for (let index = 0; index < 30; index += 1) h.Input.setActive(false, { reason: 'page-hidden', resetKeyboard: false });
  assert.equal(lifecycleCount(), parked, 'repeated parked callbacks must also be deduplicated');
  assert.equal(before < firstObservation, true);
});

test('visible controlled gate rejection records an unexpected incident without a business send', () => {
  const incidents = [];
  const h = loadRecoveryFixture({ onIncident: (reason) => incidents.push(reason) });
  const showDock = makeTarget({ dataset: { action: 'showDock' } });
  h.document.querySelectorAll = (selector) => (
    selector === '.action-btn, [data-mobile-action]' ? [showDock] : []
  );
  h.Input.setupActionButtons();
  showDock.dispatch('click');

  const command = h.sent.find(({ payload }) => payload?.type === 'command' && payload.action === 'showDock');
  assert.ok(command);
  h.Input.acceptMouseAck({
    schemaVersion: 2,
    inputType: 'command',
    inputIds: command.payload.inputIds,
    leaseEpoch: command.payload.leaseEpoch,
    appliedSeq: 0,
    status: 'invalid-input',
  });

  const before = h.writes().length;
  h.keydown();
  assert.equal(h.writes().length, before, 'blocked physical keydown must not emit a business write');
  assert.deepEqual(incidents, ['input-gate-unexpected']);
});

test('tracked user release ACK loss remains eligible for mouse, physical key, and touch', () => {
  const scenarios = [
    {
      kind: 'mouse-up',
      touchPoints: 0,
      send(h) { h.pointer('pointerdown'); h.pointer('pointerup'); },
      isDown(payload) { return payload.type === 'mouse' && payload.action === 'down'; },
      isRelease(payload) { return payload.type === 'mouse' && payload.action === 'up'; },
      releaseAction: 'up',
    },
    {
      kind: 'key-up',
      touchPoints: 0,
      send(h) { h.keydown(); h.keyup(); },
      isDown(payload) {
        return payload.type === 'keyboard' && payload.action === 'key'
          && payload.payload?.phase === 'down';
      },
      isRelease(payload) {
        return payload.type === 'keyboard' && payload.action === 'key'
          && payload.payload?.phase === 'up';
      },
      releaseAction: 'key',
    },
    {
      kind: 'touch-up',
      touchPoints: 1,
      send(h) {
        h.video.dispatch('pointerdown', {
          pointerType: 'touch', pointerId: 1, isPrimary: true,
          clientX: 400, clientY: 300, buttons: 1,
        });
        h.video.dispatch('pointerup', {
          pointerType: 'touch', pointerId: 1, isPrimary: true,
          clientX: 400, clientY: 300, buttons: 0,
        });
      },
      isDown(payload) {
        return payload.type === 'mouse' && payload.action === 'down';
      },
      isRelease(payload) {
        return payload.type === 'mouse' && payload.action === 'up';
      },
      releaseAction: 'up',
    },
  ];

  for (const scenario of scenarios) {
    const incidents = [];
    const h = loadRecoveryFixture({
      touchPoints: scenario.touchPoints,
      onIncident: (reason, identity) => incidents.push({ reason, identity }),
    });
    scenario.send(h);
    const writes = h.writes().filter((payload) => scenario.isDown(payload) || scenario.isRelease(payload));
    assert.equal(writes.length, 2, scenario.kind);
    const down = writes.find(scenario.isDown);
    const release = writes.find(scenario.isRelease);
    assert.ok(down, scenario.kind);
    assert.ok(release, scenario.kind);
    h.ack(down);

    const beforeTimeout = h.trace.snapshot();
    const releaseDom = beforeTimeout.events.find(({ stage, inputType, action, phase }) => (
      stage === 'dom-received'
      && ((scenario.kind === 'key-up' && inputType === 'keyboard' && action === 'key' && phase === 'up')
        || (scenario.kind !== 'key-up' && inputType === 'pointer' && action === 'up'))
    ));
    const releaseSend = beforeTimeout.events.find(({ stage, inputType, action, phase, accepted }) => (
      stage === 'transport-send' && accepted === true
      && ((scenario.kind === 'key-up' && inputType === 'keyboard' && action === 'key' && phase === 'up')
        || (scenario.kind !== 'key-up' && inputType === 'pointer' && action === 'up'))
    ));
    assert.ok(releaseDom, scenario.kind);
    assert.ok(releaseSend, scenario.kind);
    assert.equal(releaseSend.eventId, releaseDom.eventId, scenario.kind);

    h.advance(3001);
    const snapshot = h.trace.snapshot();
    assert.equal(snapshot.counters.ackTimeoutCount, 1, scenario.kind);
    assert.equal(incidents.length, 1, scenario.kind);
    assert.equal(incidents[0].reason, 'input-ack-timeout', scenario.kind);
    const timeout = snapshot.events.find(({ stage, action }) => stage === 'ack-timeout' && action === scenario.releaseAction);
    assert.ok(timeout, scenario.kind);
    assert.equal(timeout.eventId, releaseDom.eventId, scenario.kind);
  }
});

test('unmatched, cancelled, hidden, local-focus, revoked, paused, and uncertain releases do not incident', () => {
  const cases = [
    {
      name: 'unmatched mouse release',
      run(h) { h.pointer('pointerup'); },
      assertWrites(h) {
        assert.equal(h.writes().filter((payload) => payload.type === 'mouse' && payload.action === 'up').length, 0);
      },
    },
    {
      name: 'cancelled mouse release',
      run(h) {
        h.pointer('pointerdown');
        const down = h.writes().find((payload) => payload.type === 'mouse' && payload.action === 'down');
        h.ack(down);
        h.pointer('pointercancel');
        h.pointer('pointerup');
      },
      assertWrites(h) {
        assert.equal(h.writes().filter((payload) => payload.type === 'mouse' && payload.action === 'reset').length, 1);
        assert.equal(h.writes().filter((payload) => payload.type === 'mouse' && payload.action === 'up').length, 0);
      },
    },
    {
      name: 'no-send mouse release',
      options: { channels: 'none' },
      run(h) { h.pointer('pointerdown'); h.pointer('pointerup'); },
      assertWrites(h) {
        assert.equal(h.writes().filter((payload) => payload.type === 'mouse').length, 0);
      },
    },
    {
      name: 'hidden before deferred touch send',
      options: { touchPoints: 1 },
      run(h) {
        h.video.dispatch('pointerdown', {
          pointerType: 'touch', pointerId: 2, isPrimary: true,
          clientX: 400, clientY: 300, buttons: 1,
        });
        h.document.hidden = true;
        h.advance(550);
      },
    },
    {
      name: 'media gate closes before tracked release',
      run(h) {
        h.pointer('pointerdown');
        const down = h.writes().find((payload) => payload.type === 'mouse' && payload.action === 'down');
        h.ack(down);
        h.WebRTC.getDesktopInputGateSnapshot = () => ({ enabled: false, blockedReasons: ['media-gate'] });
        h.pointer('pointerup');
      },
      assertWrites(h) {
        assert.equal(h.writes().filter((payload) => payload.type === 'mouse' && payload.action === 'up').length, 1);
      },
    },
    {
      name: 'terminal focus release',
      run(h) {
        h.keydown();
        const down = h.writes().find((payload) => payload.type === 'keyboard' && payload.payload?.phase === 'down');
        h.ack(down);
        const terminal = h.document.getElementById('terminalComposer');
        terminal.id = 'terminalComposer';
        h.keyup({ target: terminal });
      },
      assertWrites(h) {
        assert.equal(h.writes().filter((payload) => payload.type === 'keyboard' && payload.payload?.phase === 'up').length, 1);
      },
    },
    {
      name: 'local editor focus release',
      run(h) {
        h.keydown();
        const down = h.writes().find((payload) => payload.type === 'keyboard' && payload.payload?.phase === 'down');
        h.ack(down);
        const editor = h.document.getElementById('remoteTextInput');
        editor.id = 'remoteTextInput';
        h.keyup({ target: editor });
      },
      assertWrites(h) {
        assert.equal(h.writes().filter((payload) => payload.type === 'keyboard' && payload.payload?.phase === 'up').length, 1);
      },
    },
    {
      name: 'revoked lease release',
      run(h) {
        h.pointer('pointerdown');
        const down = h.writes().find((payload) => payload.type === 'mouse' && payload.action === 'down');
        h.ack(down);
        h.Input.setControlLease(null);
        h.pointer('pointerup');
      },
    },
    {
      name: 'manual keyboard pause release',
      run(h) {
        h.keydown();
        const down = h.writes().find((payload) => payload.type === 'keyboard' && payload.payload?.phase === 'down');
        h.ack(down);
        h.Input.parkKeyboard('manual-pause');
        h.keyup();
      },
      assertWrites(h) {
        assert.equal(h.writes().filter((payload) => payload.type === 'keyboard' && payload.payload?.phase === 'up').length, 0);
      },
    },
    {
      name: 'uncertain draft release',
      run(h) {
        h.keydown();
        const down = h.writes().find((payload) => payload.type === 'keyboard' && payload.payload?.phase === 'down');
        h.ack(down);
        h.Input.mobileTextInputAdapter.invalidateContext('visibility-hidden');
        h.keyup();
      },
      assertWrites(h) {
        assert.equal(h.writes().filter((payload) => payload.type === 'keyboard' && payload.payload?.phase === 'up').length, 1);
      },
    },
  ];

  for (const scenario of cases) {
    const incidents = [];
    const h = loadRecoveryFixture({
      ...(scenario.options || {}),
      onIncident: (reason, identity) => incidents.push({ reason, identity }),
    });
    scenario.run(h);
    scenario.assertWrites?.(h);
    h.advance(3001);
    assert.equal(incidents.length, 0, scenario.name);
  }
});

test('touch and IME reliable writes retain bounded attribution for timeout incidents', () => {
  const touchIncidents = [];
  const touch = loadRecoveryFixture({
    touchPoints: 1,
    onIncident: (reason, identity) => touchIncidents.push({ reason, identity }),
  });
  touch.video.dispatch('pointerdown', {
    pointerType: 'touch', pointerId: 1, isPrimary: true,
    clientX: 400, clientY: 300, buttons: 1,
  });
  touch.video.dispatch('pointerup', {
    pointerType: 'touch', pointerId: 1, isPrimary: true,
    clientX: 400, clientY: 300, buttons: 0,
  });
  touch.advance(3001);
  const touchSnapshot = touch.trace.snapshot();
  const touchWrites = touchSnapshot.events.filter(({ stage, inputType, accepted, action }) => (
    stage === 'transport-send' && inputType === 'pointer' && accepted === true
      && ['down', 'up'].includes(action)
  ));
  assert.equal(touchWrites.length, 2);
  assert.ok(touchWrites.every(({ eventId }) => Number.isSafeInteger(eventId)));
  assert.ok(touchIncidents.length > 0);
  assert.ok(touchIncidents.every(({ reason, identity }) => (
    reason === 'input-ack-timeout'
      && identity.connectionAttemptId === 'recovery-attempt-1'
      && identity.leaseEpoch === 7
  )));

  const imeIncidents = [];
  const ime = loadRecoveryFixture({
    touchPoints: 1,
    onIncident: (reason, identity) => imeIncidents.push({ reason, identity }),
  });
  const mobileInput = ime.elements.get('mobileTextInput');
  mobileInput.dispatch('compositionstart');
  mobileInput.value = 'ime-canary\u200b';
  mobileInput.dispatch('compositionupdate');
  mobileInput.dispatch('input');
  mobileInput.dispatch('compositionend');
  ime.advance(3001);
  const imeSnapshot = ime.trace.snapshot();
  const imeWrites = imeSnapshot.events.filter(({ stage, inputType, accepted, action }) => (
    stage === 'transport-send' && inputType === 'keyboard' && accepted === true && action === 'text'
  ));
  assert.equal(imeWrites.length, 1);
  assert.ok(Number.isSafeInteger(imeWrites[0].eventId));
  assert.ok(imeIncidents.length > 0);
  assert.ok(imeIncidents.every(({ reason, identity }) => (
    reason === 'input-ack-timeout'
      && identity.connectionAttemptId === 'recovery-attempt-1'
      && identity.leaseEpoch === 7
  )));
  const json = JSON.stringify({ touchSnapshot, imeSnapshot, touchIncidents, imeIncidents });
  assert.doesNotMatch(json, /ime-canary|recovery-lease-0001|relX|relY/);
});

test('deferred long-press retains the originating desktop focus for timeout incidents', () => {
  const incidents = [];
  const h = loadRecoveryFixture({
    touchPoints: 1,
    onIncident: (reason, identity) => incidents.push({ reason, identity }),
  });
  h.video.dispatch('pointerdown', {
    pointerType: 'touch', pointerId: 11, isPrimary: true,
    clientX: 400, clientY: 300, buttons: 1,
  });
  h.advance(550);

  const snapshot = h.trace.snapshot();
  const dom = snapshot.events.find(({ stage, inputType, action }) => (
    stage === 'dom-received' && inputType === 'pointer' && action === 'down'
  ));
  const down = snapshot.events.find(({ stage, inputType, action, accepted }) => (
    stage === 'transport-send' && inputType === 'pointer' && action === 'down' && accepted === true
  ));
  assert.ok(dom);
  assert.ok(down);
  assert.equal(down.eventId, dom.eventId);

  h.advance(3001);
  assert.equal(h.trace.snapshot().counters.ackTimeoutCount, 1);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].reason, 'input-ack-timeout');
  assert.equal(incidents[0].identity.connectionAttemptId, 'recovery-attempt-1');
  assert.equal(incidents[0].identity.leaseEpoch, 7);
});

test('deferred drag-start retains the originating desktop focus for timeout incidents', () => {
  const incidents = [];
  const h = loadRecoveryFixture({
    touchPoints: 1,
    onIncident: (reason, identity) => incidents.push({ reason, identity }),
  });
  h.video.dispatch('pointerdown', {
    pointerType: 'touch', pointerId: 12, isPrimary: true,
    clientX: 400, clientY: 300, buttons: 1,
  });
  h.video.dispatch('pointermove', {
    pointerType: 'touch', pointerId: 12, isPrimary: true,
    clientX: 430, clientY: 300, buttons: 1,
  });

  const snapshot = h.trace.snapshot();
  const dom = snapshot.events.find(({ stage, inputType, action }) => (
    stage === 'dom-received' && inputType === 'pointer' && action === 'down'
  ));
  const down = snapshot.events.find(({ stage, inputType, action, accepted }) => (
    stage === 'transport-send' && inputType === 'pointer' && action === 'down' && accepted === true
  ));
  assert.ok(dom);
  assert.ok(down);
  assert.equal(down.eventId, dom.eventId);

  h.advance(3001);
  assert.equal(h.trace.snapshot().counters.ackTimeoutCount, 1);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].reason, 'input-ack-timeout');
  assert.equal(incidents[0].identity.connectionAttemptId, 'recovery-attempt-1');
  assert.equal(incidents[0].identity.leaseEpoch, 7);
});

test('deferred mobile text drain retains the originating mobile focus for timeout incidents', () => {
  const incidents = [];
  const h = loadRecoveryFixture({
    touchPoints: 1,
    onIncident: (reason, identity) => incidents.push({ reason, identity }),
  });
  const mobileInput = h.elements.get('mobileTextInput');
  mobileInput.value = 'abcdefghijklmnopq';
  mobileInput.dispatch('input');
  const initialText = h.writes().find(({ action }) => action === 'text');
  assert.ok(initialText);
  h.ack(initialText);

  mobileInput.value = '\u200b';
  mobileInput.dispatch('input');
  const immediateDeletes = h.writes().filter(({ action }) => action === 'batch');
  assert.equal(immediateDeletes.length, 16);
  immediateDeletes.forEach((payload) => h.ack(payload));
  h.advance(0);

  const snapshot = h.trace.snapshot();
  const dom = snapshot.events.filter(({ stage, inputType, action }) => (
    stage === 'dom-received' && inputType === 'text' && action === 'text'
  )).at(-1);
  const deletes = snapshot.events.filter(({ stage, inputType, action, accepted }) => (
    stage === 'transport-send' && inputType === 'keyboard' && action === 'batch' && accepted === true
  ));
  assert.ok(dom);
  assert.equal(deletes.length, 17);
  assert.ok(deletes.every(({ eventId }) => eventId === dom.eventId));

  h.advance(3001);
  assert.equal(h.trace.snapshot().counters.ackTimeoutCount, 1);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].reason, 'input-ack-timeout');
  assert.equal(incidents[0].identity.connectionAttemptId, 'recovery-attempt-1');
  assert.equal(incidents[0].identity.leaseEpoch, 7);
});

test('deferred touch send refreshes current visibility before incident eligibility', () => {
  const incidents = [];
  const h = loadRecoveryFixture({
    touchPoints: 1,
    onIncident: (reason, identity) => incidents.push({ reason, identity }),
  });
  h.video.dispatch('pointerdown', {
    pointerType: 'touch', pointerId: 13, isPrimary: true,
    clientX: 400, clientY: 300, buttons: 1,
  });
  h.document.hidden = true;
  h.advance(550);

  const down = h.trace.snapshot().events.find(({ stage, inputType, action, accepted }) => (
    stage === 'transport-send' && inputType === 'pointer' && action === 'down' && accepted === true
  ));
  assert.ok(down);
  h.advance(3001);
  assert.equal(h.trace.snapshot().counters.ackTimeoutCount, 1);
  assert.equal(incidents.length, 0);
});

test('deferred touch dispatch retains desktop focus through nested mobile scope', () => {
  const h = loadRecoveryFixture({ touchPoints: 1 });
  const nestedScopes = [];
  const sendInput = h.WebRTC.sendInput;
  h.WebRTC.sendInput = function tracedSendInput(payload) {
    nestedScopes.push({
      action: payload?.action,
      eventId: h.Input._inputTraceContext?.eventId ?? null,
      focusKind: h.Input._inputTraceContext?.focusKind,
    });
    return sendInput.call(this, payload);
  };

  h.video.dispatch('pointerdown', {
    pointerType: 'touch', pointerId: 14, isPrimary: true,
    clientX: 400, clientY: 300, buttons: 1,
  });
  assert.equal(h.Input._inputTraceContext, null);
  h.advance(550);

  const snapshot = h.trace.snapshot();
  const dom = snapshot.events.find(({ stage, inputType, action }) => (
    stage === 'dom-received' && inputType === 'pointer' && action === 'down'
  ));
  const down = nestedScopes.find(({ action }) => action === 'down');
  assert.ok(dom);
  assert.ok(down);
  assert.equal(down.eventId, dom.eventId);
  assert.equal(down.focusKind, 'desktop');
});

test('invalid nested focus categories are not retained for trace eligibility', () => {
  const h = loadRecoveryFixture({ touchPoints: 1 });
  let nestedContext = null;
  h.Input._inputTraceContext = { focusKind: 'desktop', incidentEligible: true };
  h.Input._withInputTraceEvent(99, () => {
    nestedContext = { ...h.Input._inputTraceContext };
  }, { refreshEligibility: true, focusKind: 'untrusted-focus' });

  assert.equal(nestedContext.focusKind, undefined);
  assert.equal(nestedContext.incidentEligible, false);
});

test('recovery API unlocks a click and key only after both owned reset ACKs', () => {
  const h = loadRecoveryFixture();
  h.pointer('pointerdown');
  h.pointer('pointerup');
  h.blur();

  assert.equal(typeof h.Input.requestInputRecovery, 'function');
  assert.equal(h.Input.requestInputRecovery({ source: 'auto' }), true);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);

  const resets = h.writes().filter((payload) => payload.action === 'reset');
  assert.equal(resets.length, 2);
  const mouseReset = resets.find((payload) => payload.type === 'mouse');
  const keyboardReset = resets.find((payload) => payload.type === 'keyboard');
  assert.ok(mouseReset);
  assert.ok(keyboardReset);

  h.ack(keyboardReset);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  h.ack(mouseReset);
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);

  const freshStart = h.writes().length;
  h.pointer('pointerdown');
  h.pointer('pointerup');
  const freshMouse = h.writes().slice(freshStart);
  freshMouse.forEach((payload) => h.ack(payload));
  h.keydown();
  h.keyup();
  const fresh = h.writes().slice(freshStart);
  assert.deepEqual(fresh.map((payload) => [payload.type, payload.action, payload.payload?.phase || '']), [
    ['mouse', 'down', ''], ['mouse', 'up', ''], ['keyboard', 'key', 'down'], ['keyboard', 'key', 'up'],
  ]);
});

test('authoritative expiry during a drag cannot enqueue another reset on the revoked lease', () => {
  const h = loadRecoveryFixture();
  h.context.Diagnostic.cancelLeaseResets = scope => h.trace.cancelLeaseResets(scope);
  h.pointer('pointerdown');
  h.ack(h.writes().at(-1));
  const before = h.writes().length;
  h.WebRTC.handleControlState({ state: 'REVOKING', controller: false, reason: 'lease-expired', leaseEpoch: 8 });
  assert.equal(h.writes().length, before);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  assert.equal(h.Input._pressedMouseButtons.size, 0);
  h.advance(3500);
  assert.equal(h.trace.snapshot().counters.ackTimeoutCount, 0);
});

test('in-flight surface ACKs after blur recover into fresh desktop mouse and key input', () => {
  const h = loadRecoveryFixture();
  h.pointer('pointerdown');
  h.pointer('pointerup');
  const surfaceWrites = h.writes().filter((payload) => payload.type === 'mouse'
    && ['down', 'up'].includes(payload.action));
  assert.equal(surfaceWrites.length, 2);
  assert.equal(h.Input.getDiagnosticState().surface.state, 'pending');
  assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().hasPending, false);

  // Blur parks the in-flight surface before either gesture ACK arrives. Focus
  // starts one owned dual-reset cycle for the current lease/epoch/attempt.
  h.blur();
  h.window.dispatch('focus');
  assert.equal(h.Input.getDiagnosticState().surface.state, 'uncertain');
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'waiting');
  const resets = h.writes().filter((payload) => payload.action === 'reset');
  assert.equal(resets.length, 2);
  const mouseReset = resets.find((payload) => payload.type === 'mouse');
  const keyboardReset = resets.find((payload) => payload.type === 'keyboard');

  // A late ACK from the pre-blur gesture cannot satisfy the new recovery
  // owner, even though it uses the same lease and attempt.
  for (const gesture of surfaceWrites) {
    assert.equal(h.ack(gesture).status, 'stale');
  }
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);

  h.ack(mouseReset);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  h.ack(keyboardReset);
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);

  const freshStart = h.writes().length;
  h.pointer('pointerdown');
  h.pointer('pointerup');
  h.writes().slice(freshStart).forEach((payload) => h.ack(payload));
  h.keydown();
  h.keyup();
  assert.deepEqual(h.writes().slice(freshStart).map((payload) => (
    `${payload.type}:${payload.action}:${payload.payload?.phase || ''}`
  )), ['mouse:down:', 'mouse:up:', 'keyboard:key:down', 'keyboard:key:up']);
});

test('both recovery ACK orders restore mobile transport before fresh textarea input', () => {
  for (const order of [['mouse', 'keyboard'], ['keyboard', 'mouse']]) {
    const h = loadRecoveryFixture({ touchPoints: 5 });
    h.setDataChannelOpen(false);
    // Mirror the real DataChannel onclose seam so the transport selects the
    // connected Socket for fresh text after recovery.
    h.Input.setKeyboardDataChannelAvailable(false);
    h.blur();
    h.window.dispatch('focus');

    const resets = h.inputs().filter((payload) => payload.action === 'reset');
    const byType = Object.fromEntries(resets.map((payload) => [payload.type, payload]));
    assert.equal(resets.length, 2);
    for (const type of order) h.ack(byType[type]);

    assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered', order.join(' then '));
    assert.equal(h.Input.getEffectiveInputGate().allowed, true, order.join(' then '));
    assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().status, 'idle', order.join(' then '));

    h.elements.get('mobileTextInputBtn').dispatch('click');
    const mobile = h.elements.get('mobileTextInput');
    const before = h.inputs().length;
    mobile.value = 'fresh-mobile-text\u200b';
    mobile.dispatch('input');
    const fresh = h.inputs().slice(before).filter((payload) => payload.type === 'keyboard');
    assert.deepEqual(fresh.map((payload) => payload.action), ['text'], order.join(' then '));
  }
});

test('DataChannel loss with no lease records pending context and starts one dual reset after regrant', () => {
  const h = loadRecoveryFixture();
  h.Input.setControlLease(null);
  h.setDataChannelOpen(false);
  const before = h.inputs().length;
  h.Input.setKeyboardDataChannelAvailable(false);
  assert.equal(h.inputs().length, before);
  assert.equal(h.Input._recoveryCycle.state, 'idle');
  assert.equal(h.Input.getDiagnosticState().recovery.pendingWithoutLease, true);

  h.Input.setControlLease({ leaseId: 'regrant-lease', leaseEpoch: 8 });
  const resets = h.inputs().slice(before).filter((payload) => payload.action === 'reset');
  assert.equal(resets.filter((payload) => payload.type === 'keyboard').length, 1);
  assert.equal(resets.filter((payload) => payload.type === 'mouse').length, 1);
  resets.forEach((payload) => h.ack(payload));
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered');
  assert.equal(h.Input.getDiagnosticState().recovery.contextRecoveryRequired, false);
});

test('DataChannel loss claims the transport keyboard reset without duplicating it', () => {
  const h = loadRecoveryFixture();
  h.setDataChannelOpen(false);
  h.Input.setKeyboardDataChannelAvailable(false);
  const resets = h.inputs().filter((payload) => payload.action === 'reset');
  assert.equal(resets.filter((payload) => payload.type === 'keyboard').length, 1);
  assert.equal(resets.filter((payload) => payload.type === 'mouse').length, 1);
  resets.forEach((payload) => h.ack(payload));
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered');
});

function deliverInputAck(h, write, overrides = {}) {
  const source = h.sent.find(e => e.payload === write)?.event === 'input'
    ? { transport: 'socket', socket: h.WebRTC.socket }
    : { transport: 'datachannel', dataChannel: h.WebRTC.inputChannel };
  const ack = { type: 'input_ack', schemaVersion: 2, inputType: write.type,
    inputIds: write.inputIds, leaseEpoch: write.leaseEpoch, appliedSeq: write.seq,
    status: 'applied', ...overrides };
  h.WebRTC.acceptObservedInputAck(ack, source);
}

for (const transport of ['socket', 'both']) {
  for (const kind of ['mouse-future', 'mouse-extra-id', 'keyboard-extra-id', 'mouse-attempt', 'keyboard-attempt']) {
    test(`a malformed ${kind} reset ACK cannot change either ledger or unlock recovery (${transport})`, () => {
      const h = loadRecoveryFixture({ channels: transport });
      h.Input.mobileTextInputAdapter.invalidateContext('test');
      h.Input.requestInputRecovery({ source: 'auto' });
      const resets = h.inputs().filter(p => p.action === 'reset');
      const target = resets.find(p => kind.startsWith(p.type));
      assert.equal(target.seq, 1);
      const invalid = kind === 'mouse-future' ? { appliedSeq: 101 }
        : kind.endsWith('-attempt') ? { connectionAttemptId: 'previous-attempt' }
        : { inputIds: [...target.inputIds, 'unrelated-write'] };
      deliverInputAck(h, target, invalid);
      assert.equal(h.Input._getInputBudget().snapshot().pendingCount, 2);
      assert.equal(h.Input._recoveryCycle.mouseConfirmed, false);
      assert.equal(h.Input._recoveryCycle.keyboardConfirmed, false);
      deliverInputAck(h, resets.find(p => p !== target));
      assert.equal(h.Input.getEffectiveInputGate().allowed, false);
      assert.equal(h.Input._recoveryCycle.state, 'waiting');
      deliverInputAck(h, target);
      assert.equal(h.Input.getEffectiveInputGate().allowed, true);
      assert.equal(h.Input._getInputBudget().snapshot().pendingCount, 0);
    });
  }
}

async function floodWheel(h, touch = false) {
  if (touch) {
    h.Input.bindTouchAdapter(h.video);
    h.pointer('pointerdown', { pointerType: 'touch', pointerId: 1, isPrimary: true });
    h.pointer('pointerdown', { pointerType: 'touch', pointerId: 2 });
  }
  for (let i = 1; i <= 40; i++) {
    if (touch) h.pointer('pointermove', { pointerType: 'touch', pointerId: 2, clientY: 300 + i * 2 });
    else h.video.dispatch('wheel', { clientX: 400, clientY: 300, deltaX: 0, deltaY: 1 });
    await Promise.resolve();
    h.advance(16);
  }
}

for (const touch of [false, true]) {
  test(`slow wheel ACKs keep one coalesced slot and reserve keyboard/reset capacity (touch=${touch})`, async () => {
    const h = loadRecoveryFixture({ touchPoints: touch ? 5 : 0 });
    await floodWheel(h, touch);
    const wheels = () => h.inputs().filter(p => p.action === 'wheel');
    assert.equal(wheels().length, 16);
    assert.equal(h.Input._getInputBudget().snapshot().pendingCount, 16);
    assert.equal(h.Input._recoveryCycle.state, 'idle');
    assert.equal(h.sent.some(e => e.event === 'control-release'), false);
    assert.equal(h.Input._pendingWheel.deltaY, 24);
    h.keydown();
    assert.equal(h.inputs().at(-1).action, 'key');
    deliverInputAck(h, wheels()[8]);
    await Promise.resolve();
    assert.equal(wheels().length, 17);
    assert.equal(wheels().at(-1).seq, 17);
    assert.equal(wheels().at(-1).payload.deltaY, 24);
    assert.equal(h.Input._pendingWheel, null);
    deliverInputAck(h, wheels().at(-1));
    h.Input.setKeyboardDataChannelAvailable(false);
    const resets = h.inputs().filter(p => p.action === 'reset');
    assert.equal(resets.length, 2);
    resets.forEach(p => deliverInputAck(h, p));
    h.advance(4000);
    assert.equal(h.Input.getEffectiveInputGate().allowed, true);
    assert.equal(h.Input._getInputBudget().snapshot().pendingCount, 0);
    assert.equal(wheels().length, 17);
  });
}

for (const boundary of ['blur', 'disconnect', 'attempt', 'recovery', 'lease']) {
  test(`backpressured wheel cannot replay across ${boundary}`, async () => {
    const h = loadRecoveryFixture();
    await floodWheel(h);
    const wheels = h.inputs().filter(p => p.action === 'wheel');
    assert.equal(wheels.length, 16);
    if (boundary === 'blur') h.blur();
    if (boundary === 'disconnect') h.WebRTC.freezeControl('signal-disconnect');
    if (boundary === 'attempt') {
      h.WebRTC.currentConnectionAttemptId = 'wheel-attempt-2';
      h.Input.onConnectionAttemptChanged('wheel-attempt-2');
    }
    if (boundary === 'recovery') h.Input.setKeyboardDataChannelAvailable(false);
    if (boundary === 'lease') h.Input.setControlLease({ leaseId: 'new-wheel-lease', leaseEpoch: 8 });
    assert.equal(h.Input._pendingWheel, null);
    deliverInputAck(h, wheels.at(-1));
    h.inputs().filter(p => p.action === 'reset').forEach(p => deliverInputAck(h, p));
    await Promise.resolve();
    h.advance(100);
    assert.equal(h.inputs().filter(p => p.action === 'wheel').length, 16);
  });
}

test('keyboard ACK frees a shared wheel slot and an unconfirmed wheel is never resubmitted', async () => {
  const h = loadRecoveryFixture();
  h.keydown();
  const key = h.inputs().at(-1);
  await floodWheel(h);
  const wheels = () => h.inputs().filter(p => p.action === 'wheel');
  assert.equal(wheels().length, 15);
  assert.equal(h.Input._pendingWheel.deltaY, 25);
  deliverInputAck(h, key);
  await Promise.resolve();
  assert.equal(wheels().length, 16);
  assert.equal(wheels().at(-1).payload.deltaY, 25);
  deliverInputAck(h, key);
  await Promise.resolve();
  h.advance(3001);
  assert.equal(wheels().length, 16);
  assert.equal(h.inputs().filter(p => p.action === 'reset').length, 2);
  assert.equal(h.Input._recoveryCycle.state, 'waiting');
  assert.equal(h.sent.filter(e => e.event === 'control-release').length, 0);
});

for (const boundary of ['lease', 'recovery', 'during-recovery']) {
  test(`a pending touch frame cannot carry a wheel past ${boundary}`, () => {
    const frames = [];
    const h = loadRecoveryFixture({ touchPoints: 5, requestFrame: callback => frames.push(callback) });
    h.pointer('pointerdown', { pointerType: 'touch', pointerId: 1, isPrimary: true });
    h.pointer('pointerdown', { pointerType: 'touch', pointerId: 2 });
    if (boundary === 'during-recovery') h.Input.setKeyboardDataChannelAvailable(false);
    h.pointer('pointermove', { pointerType: 'touch', pointerId: 2, clientY: 340 });
    assert.equal(h.Input._touchAdapters.get(h.video).getSnapshot().wheelPending, true);
    if (boundary === 'lease') h.Input.setControlLease({ leaseId: 'new-wheel-lease', leaseEpoch: 8 });
    if (boundary === 'recovery') h.Input.setKeyboardDataChannelAvailable(false);
    h.inputs().filter(p => p.action === 'reset').forEach(p => deliverInputAck(h, p));
    frames.forEach(cb => cb());
    assert.equal(h.inputs().some(p => p.action === 'wheel'), false);
  });
}

for (const type of ['command', 'keyboard']) {
  test(`a full budget rejects ${type} and unsent resets as input-capacity, never an ACK timeout`, () => {
    const h = loadRecoveryFixture();
    for (let i = 0; i < 32; i++) assert.ok(h.Input.sendInput('command', 'copy', {}));
    if (type === 'command') assert.equal(h.Input.sendInput('command', 'copy', {}), null);
    else h.keydown();
    assert.equal(h.Input.getDiagnosticState().recovery.reason, 'input-capacity');
    assert.equal(h.sent.filter(e => e.event === 'control-release').length, 1);
    assert.equal(h.sent.filter(e => e.payload?.action === 'reset').length, 0);
    assert.equal(h.WebRTC._quarantinedInputChannel == null, true);
  });
}

for (const fault of ['dc-full', 'sequence-gap', 'socket-sequence-gap', 'future-sequence']) {
  for (const first of ['keyboard', 'mouse']) {
    test(`internal keyboard reset joins a single recovery without focus or paint (${fault}, ${first} first)`, () => {
      const h = loadRecoveryFixture({ channels: fault === 'socket-sequence-gap' ? 'socket' : 'both' });
      if (fault === 'dc-full') h.WebRTC.inputChannel.bufferedAmount = 524289;
      h.keydown();
      if (fault === 'future-sequence') deliverInputAck(h, h.inputs().at(-1), { appliedSeq: 45 });
      else if (fault !== 'dc-full') deliverInputAck(h, h.inputs().at(-1), { status: 'sequence-gap', appliedSeq: 0 });
      else h.WebRTC.inputChannel.bufferedAmount = 0;
      const resets = h.inputs().filter(p => p.action === 'reset');
      assert.deepEqual(resets.map(p => p.type).sort(), ['keyboard', 'mouse']);
      assert.equal(h.Input._recoveryCycle.state, 'waiting');
      deliverInputAck(h, resets.find(p => p.type === first));
      assert.equal(h.Input.getEffectiveInputGate().allowed, false);
      assert.equal(h.Input.sendInput('command', 'copy', {}), null);
      assert.equal(h.Input.sendInput('mouse', 'down', { button: 'left' }), null);
      deliverInputAck(h, resets.find(p => p.type !== first));
      h.advance(60000);
      assert.equal(h.Input.getEffectiveInputGate().allowed, true);
      assert.equal(h.Input._getInputBudget().snapshot().pendingCount, 0);
      assert.equal(h.inputs().filter(p => p.action === 'reset').length, 2);
      const before = h.inputs().length;
      h.keydown();
      assert.equal(h.inputs().length, before + 1);
    });
  }
}

test('keyboard mode changes and controller-detected Shift mismatches each reconcile both reset acknowledgements', () => {
  const h = loadRecoveryFixture();
  h.Input.keyboardController.setMode('windows');
  const modeResets = h.inputs().filter(p => p.action === 'reset');
  assert.deepEqual(modeResets.map(p => p.type).sort(), ['keyboard', 'mouse']);
  modeResets.forEach(p => deliverInputAck(h, p));
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
  assert.equal(h.Input.keyboardController.getSnapshot().mode, 'windows');
  const before = h.inputs().length;
  h.keydown({ code: 'ShiftLeft', key: 'Shift', shiftKey: true });
  h.keyup({ code: 'ShiftLeft', key: 'Shift', getModifierState: name => name === 'Shift' });
  const resets = h.inputs().slice(before).filter(p => p.action === 'reset');
  assert.deepEqual(resets.map(p => p.type).sort(), ['keyboard', 'mouse']);
  resets.forEach(p => deliverInputAck(h, p));
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
});

function restoreLease(h, lease) {
  h.WebRTC.socket.connected = true;
  h.WebRTC.socket.id = 'rebound-socket';
  h.WebRTC.controlState = { ...h.WebRTC.controlState, controller: true, lease, state: 'ACTIVE' };
  h.Input.setControlLease(lease);
  h.Input.setActive(true);
}

test('same socket ID rebind retires both old resets while retaining the lease sequence', () => {
  const h = loadRecoveryFixture();
  h.WebRTC.socket.id = 'rebound-socket';
  const lease = h.Input.activeControlLease;
  h.Input.mobileTextInputAdapter.invalidateContext('test');
  h.Input.requestInputRecovery({ source: 'auto' });
  const old = h.inputs().filter(p => p.action === 'reset');
  assert.equal(old.length, 2);
  h.WebRTC.socket.connected = false;
  h.WebRTC.freezeControl('signal-disconnect');
  assert.equal(h.ack(old.find(p => p.type === 'keyboard')).status, 'stale');
  const count = h.inputs().length;
  restoreLease(h, lease);
  const fresh = h.inputs().slice(count);
  assert.equal(fresh.length, 2);
  for (const write of old) {
    const next = fresh.find(p => p.type === write.type);
    assert.equal(next.action, 'reset');
    assert.notDeepEqual(next.inputIds, write.inputIds);
    assert.ok(next.seq > write.seq);
    deliverInputAck(h, write);
  }
  assert.equal(h.Input._recoveryCycle.keyboardConfirmed, false);
  assert.equal(h.Input._recoveryCycle.mouseConfirmed, false);
  fresh.forEach(p => deliverInputAck(h, p));
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
  assert.equal(h.Input._getInputBudget().snapshot().pendingCount, 0);
});

for (const delay of [100, 4000]) {
  for (const kind of ['rebind', 'new-lease']) {
    test(`pointer held at signaling loss retires the old reset and recovers (${kind}, ${delay}ms)`, () => {
      const h = loadRecoveryFixture();
      h.WebRTC.socket.id = 'first-socket';
      const oldLease = h.Input.activeControlLease;
      h.pointer('pointerdown');
      deliverInputAck(h, h.inputs().at(-1));
      h.WebRTC.socket.connected = false;
      h.WebRTC.freezeControl('signal-disconnect');
      const reset = h.inputs().at(-1);
      assert.equal(reset.action, 'reset');
      h.advance(48);
      deliverInputAck(h, reset);
      assert.equal(h.Input.getEffectiveInputGate().allowed, false);
      assert.match(h.elements.get('inputRecoveryNoticeText').textContent, /信令|连接/);
      h.advance(delay);
      const count = h.inputs().length;
      if (kind === 'new-lease') h.Input.setControlLease(null);
      restoreLease(h, kind === 'new-lease' ? { leaseId: 'different-lease', leaseEpoch: 9 } : oldLease);
      const next = h.inputs().slice(count);
      assert.deepEqual(next.map(p => p.type).sort(), ['keyboard', 'mouse']);
      for (const write of next) assert.equal(write.action, 'reset');
      assert.notDeepEqual(next.find(p => p.type === 'mouse').inputIds, reset.inputIds);
      deliverInputAck(h, reset);
      deliverInputAck(h, next[1]);
      assert.equal(h.Input.getEffectiveInputGate().allowed, false);
      deliverInputAck(h, next[0]);
      assert.equal(h.Input.getEffectiveInputGate().allowed, true);
      h.advance(5000);
      assert.equal(h.Input.getEffectiveInputGate().allowed, true);
      assert.equal(h.Input._getInputBudget().snapshot().pendingCount, 0);
      assert.equal(h.sent.some(e => e.event === 'control-release'), false);
    });
  }
}

for (const kind of ['suspended', 'expired', 'expired-composition']) {
  test(`automatic regrant keeps the local draft isolated until explicit review (${kind})`, () => {
    const h = loadRecoveryFixture({ touchPoints: 5 });
    const mobile = h.elements.get('mobileTextInput');
    h.pointer('pointerdown');
    h.elements.get('mobileTextInputBtn').dispatch('click');
    if (kind === 'expired-composition') mobile.dispatch('compositionstart');
    mobile.value = 'review-offline\u200b';
    mobile.dispatch('input');
    if (kind === 'suspended') {
      h.WebRTC.socket.connected = false;
      h.WebRTC.freezeControl('signal-disconnect');
    } else {
      h.Input.onControlLeaseExpired();
      h.Input.setActive(false);
    }
    for (const state of ['FREE', 'GRANTING']) {
      h.WebRTC.controlState = { state, reason: 'lease-expired', hostOnline: true, controller: false };
      h.Input.setControlLease(null);
      assert.equal(mobile.value, 'review-offline\u200b');
      assert.equal(h.elements.get('inputRecoveryDraftBtn').hidden, false);
      if (state === 'FREE') {
        assert.match(h.elements.get('inputRecoveryNoticeText').textContent, /过期|连接/);
        assert.equal(h.elements.get('inputRecoveryControlBtn').hidden, false);
      }
    }
    const count = h.inputs().length;
    restoreLease(h, { leaseId: 'draft-recovery', leaseEpoch: 9 });
    if (kind === 'expired-composition') {
      assert.equal(h.inputs().length, count);
      mobile.dispatch('compositionend');
    }
    const next = h.inputs().slice(count);
    assert.deepEqual(next.map(p => p.type).sort(), ['keyboard', 'mouse']);
    next.forEach(p => deliverInputAck(h, p));
    h.advance(4000);
    assert.equal(mobile.value, 'review-offline\u200b');
    const adapter = h.Input.mobileTextInputAdapter;
    assert.equal(adapter.getSnapshot().hasPending, true);
    assert.equal(adapter.retryPending(), false);
    assert.equal(h.Input.getEffectiveInputGate().allowed, false);
    assert.equal(h.inputs().some(p => p.action === 'text'), false);
    h.elements.get('mobileInputDiscardBtn').dispatch('click');
    assert.equal(h.Input.getEffectiveInputGate().allowed, true);
  });
}

test('recovery UI distinguishes expiry, reset, offline and another owner from a local input fault', () => {
  const h = loadRecoveryFixture();
  const w = h.WebRTC;
  w.socket.id = 'local-viewer';
  const intent = w._rememberControlAcquireIntent();
  intent.expiredEpoch = h.Input.activeControlLease.leaseEpoch;
  intent.waiting = true;
  h.Input.onControlLeaseExpired();
  h.Input.setControlLease(null);
  const message = h.elements.get('inputRecoveryNoticeText');
  const control = h.elements.get('inputRecoveryControlBtn');
  const check = (state, pattern, disabled) => {
    w.controlState = { controller: false, hostOnline: true, ...state };
    h.Input.updateInputRecoveryUI();
    assert.match(message.textContent, pattern);
    assert.doesNotMatch(message.textContent, /输入上下文未确认/);
    assert.equal(control.disabled, disabled);
    assert.equal(h.elements.get('inputRecoveryRetryBtn').hidden, true);
  };
  check({ state: 'REVOKING', reason: 'lease-expired' }, /过期.*自动/, true);
  check({ state: 'REVOKING', reason: 'reset-blocked' }, /主机尚未确认/, true);
  check({ state: 'FREE', hostOnline: false }, /主机离线/, true);
  w._cancelControlAcquireIntent();
  check({ state: 'FREE', reason: 'lease-expired' }, /过期.*点击/, false);
  assert.equal(control.textContent, '请求控制');
  check({ state: 'ACTIVE', controllerViewerId: 'other-viewer' }, /其他页面/, false);
  assert.equal(control.textContent, '请求接管');
});

test('explicit release during recovery cancels local draft ownership before a later grant', () => {
  const h = loadRecoveryFixture({ touchPoints: 5 });
  h.pointer('pointerdown');
  h.elements.get('mobileTextInputBtn').dispatch('click');
  const mobile = h.elements.get('mobileTextInput');
  mobile.value = 'old-context\u200b';
  mobile.dispatch('input');
  h.Input.onControlLeaseExpired();
  h.Input.setControlLease(null);
  assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().hasPending, true);
  h.WebRTC.releaseControl('manual');
  assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().hasPending, false);
  restoreLease(h, { leaseId: 'next-context-lease', leaseEpoch: 17 });
  h.advance(4000);
  assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().hasPending, false);
  assert.equal(mobile.value, '\u200b');
  assert.equal(h.inputs().some(p => p.action === 'text'), false);
});

test('owned reset rejection ACK with a non-adjacent applied prefix fails recovery immediately', () => {
  for (const status of ['stale-lease', 'invalid-input', 'unsupported-code', 'execution-failed']) {
    for (const type of ['mouse', 'keyboard']) {
      const h = loadRecoveryFixture();
      // Leave two keyboard writes unconfirmed. The next keyboard reset is
      // therefore seq=3 while the Host may truthfully reject it at prefix 0.
      h.keydown();
      h.keyup();
      h.Input._markMobileSurfaceUncertain(`negative-${type}-${status}`);
      assert.equal(h.Input.requestInputRecovery({ source: 'auto' }), true);
      const reset = h.inputs().filter((payload) => payload.action === 'reset')
        .find((payload) => payload.type === type);
      const ack = {
        schemaVersion: 2,
        inputType: type,
        inputIds: reset.inputIds,
        leaseEpoch: reset.leaseEpoch,
        appliedSeq: 0,
        status,
      };
      const result = type === 'mouse'
        ? h.Input.acceptMouseAck(ack)
        : h.Input.acceptKeyboardAck(ack);
      assert.ok(['execution-failed', 'reacquire-required'].includes(result.status),
        `${type}/${status}`);
      assert.equal(h.Input.getDiagnosticState().recovery.state, 'failed', `${type}/${status}`);
      assert.equal(h.Input.getDiagnosticState().recovery.retryAvailable, false, `${type}/${status}`);
    }
  }
});

test('dual reset does not authorize an uncertain surface-timeout draft to resend old text', () => {
  for (const order of [['mouse', 'keyboard'], ['keyboard', 'mouse']]) {
    const h = loadRecoveryFixture({ touchPoints: 5 });
    h.pointer('pointerdown');
    const mobile = h.elements.get('mobileTextInput');
    h.elements.get('mobileTextInputBtn').dispatch('click');
    mobile.value = 'old-surface-draft\u200b';
    mobile.dispatch('input');
    h.advance(3001);
    assert.equal(h.Input.getDiagnosticState().surface.state, 'uncertain', order.join(' then '));
    assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().deliveryUncertain, true,
      order.join(' then '));
    assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().retryable, false,
      order.join(' then '));

    assert.equal(h.Input._recoveryCycle.state, 'waiting', 'timeout already started the bounded cycle');
    assert.equal(h.Input.requestInputRecovery({ source: 'user' }), false, order.join(' then '));
    const resets = h.inputs().filter((payload) => payload.action === 'reset');
    const byType = Object.fromEntries(resets.map((payload) => [payload.type, payload]));
    assert.equal(resets.length, 2, order.join(' then '));
    for (const type of order) h.ack(byType[type]);

    const snapshot = h.Input.mobileTextInputAdapter.getSnapshot();
    assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered', order.join(' then '));
    assert.equal(snapshot.deliveryUncertain, true, order.join(' then '));
    assert.equal(snapshot.retryable, false, order.join(' then '));
    const beforeRetry = h.inputs().length;
    assert.equal(h.Input.mobileTextInputAdapter.retryPending(), false, order.join(' then '));
    assert.equal(h.inputs().length, beforeRetry, order.join(' then '));
  }
});

test('automatic and user recovery reset messages pass the Signal v2 wire contract', () => {
  const { validateRemoteInput } = require(path.resolve(
    __dirname, '../../signal-server/lib/remote-input-contract.js',
  ));
  for (const source of ['auto', 'user']) {
    const h = loadRecoveryFixture();
    h.setDataChannelOpen(false);
    h.blur();
    h.Input._markMobileSurfaceUncertain(`wire-${source}`);
    assert.equal(h.Input.requestInputRecovery({ source }), true, source);
    const resets = h.inputs().filter((payload) => payload.action === 'reset');
    assert.equal(resets.length, 2, source);
    assert.deepEqual(new Set(resets.map((payload) => payload.payload.reason)),
      new Set([source === 'auto' ? 'transport-change' : 'manual']), source);
    resets.forEach((payload) => assert.equal(validateRemoteInput(payload).ok, true, source));
  }
});

test('reset confirmation rejects wrong identity and expires after the bounded deadline', () => {
  const h = loadRecoveryFixture();
  h.pointer('pointerdown');
  h.pointer('pointerup');
  h.blur();
  assert.equal(h.Input.requestInputRecovery({ source: 'user' }), true);
  const resets = h.writes().filter((payload) => payload.action === 'reset');
  const mouseReset = resets.find((payload) => payload.type === 'mouse');
  const keyboardReset = resets.find((payload) => payload.type === 'keyboard');

  assert.equal(h.Input.acceptMouseAck({
    schemaVersion: 2, inputType: 'mouse', inputIds: ['wrong-reset'],
    leaseEpoch: 7, appliedSeq: mouseReset.seq, status: 'applied',
  }).status, 'stale');
  assert.equal(h.Input.acceptKeyboardAck({
    schemaVersion: 2, inputType: 'mouse', inputIds: keyboardReset.inputIds,
    leaseEpoch: 7, appliedSeq: keyboardReset.seq, status: 'applied',
  }).status, 'stale');
  assert.equal(h.Input.acceptMouseAck({
    schemaVersion: 2, inputType: 'mouse', inputIds: mouseReset.inputIds,
    leaseEpoch: 7, appliedSeq: mouseReset.seq - 1, status: 'applied',
  }).status, 'stale');
  assert.equal(h.Input.acceptMouseAck({
    schemaVersion: 2, inputType: 'mouse', inputIds: mouseReset.inputIds,
    leaseEpoch: 8, appliedSeq: mouseReset.seq, status: 'applied',
  }).status, 'stale');
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'waiting');
  const beforeTimeoutLifecycle = h.inputs().length;
  h.advance(3001);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'failed');
  assert.equal(h.Input.getDiagnosticState().recovery.retryAvailable, false);
  h.Input.setActive(true);
  assert.equal(h.inputs().length, beforeTimeoutLifecycle);
});

test('mobile context invalidation retains a draft until explicit empty recovery', () => {
  const h = loadRecoveryFixture({ touchPoints: 5 });
  const mobile = h.elements.get('mobileTextInput');
  h.Input.mobileTextInputAdapter.onTransportState('blocked');
  mobile.value = 'keep-this-draft\u200b';
  mobile.dispatch('input');
  h.Input.mobileTextInputAdapter.invalidateContext('visibility-hidden');
  assert.equal(mobile.value, 'keep-this-draft\u200b');
  assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().deliveryUncertain, true);
  assert.equal(h.Input.mobileTextInputAdapter.confirmEmptyContextRecovery(), false);
  h.Input.mobileTextInputAdapter.discardPending();
  assert.equal(h.Input.mobileTextInputAdapter.confirmEmptyContextRecovery(), true);
  assert.equal(mobile.value, '\u200b');
});

test('real media runtime and both lifecycle listeners suspend, ACK, and require a fresh frame', () => {
  const h = loadRecoveryFixture({ touchPoints: 5 });
  assert.equal(h.WebRTC.mediaActivityController.snapshot().state, 'active');
  assert.equal(h.WebRTC.mediaActivityRuntime.phase, 'active');

  h.setDataChannelOpen(false);
  const before = h.sent.length;
  const requests = h.suspendAndResume();
  assert.ok(requests.suspended);
  assert.ok(requests.active);
  assert.ok(h.sent.slice(before).some(({ event, payload }) => (
    event === 'media-activity-change' && payload.state === 'suspended'
  )));
  assert.equal(h.WebRTC.mediaActivityRuntime.phase, 'active');
  assert.equal(h.WebRTC.mediaActivityRuntime.snapshot().lastAck.state, 'active');
  assert.equal(h.WebRTC.mediaActivityRuntime.snapshot().lastAck.applied, true);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false, 'closed DC park remains gated');
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'waiting');

  const resets = h.inputs().filter((payload) => payload.action === 'reset');
  const mouseReset = resets.find((payload) => payload.type === 'mouse');
  const keyboardReset = resets.find((payload) => payload.type === 'keyboard');
  assert.equal(resets.filter((payload) => payload.type === 'mouse').length, 1);
  assert.equal(resets.filter((payload) => payload.type === 'keyboard').length, 1);
  assert.ok(mouseReset);
  assert.ok(keyboardReset);
  h.ack(mouseReset);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  h.ack(keyboardReset);
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);

  const freshStart = h.inputs().length;
  h.pointer('pointerdown');
  h.pointer('pointerup');
  const freshMouse = h.inputs().slice(freshStart);
  freshMouse.forEach((payload) => h.ack(payload));
  h.keydown();
  h.keyup();
  assert.deepEqual(h.inputs().slice(freshStart).map((payload) => (
    `${payload.type}:${payload.action}:${payload.payload?.phase || ''}`
  )), ['mouse:down:', 'mouse:up:', 'keyboard:key:down', 'keyboard:key:up']);
});

test('ordinary surface pending, IME composing, and healthy blur do not spend recovery budget', () => {
  const pending = loadRecoveryFixture();
  pending.pointer('pointerdown');
  const pendingResetCount = pending.inputs().filter((payload) => payload.action === 'reset').length;
  for (let index = 0; index < 20; index += 1) pending.Input.setActive(true);
  assert.equal(
    pending.inputs().filter((payload) => payload.action === 'reset').length,
    pendingResetCount,
  );
  assert.equal(pending.Input.getDiagnosticState().recovery.state, 'idle');
  assert.equal(pending.elements.get('inputRecoveryNotice').hidden, true);

  const composing = loadRecoveryFixture({touchPoints: 5});
  const mobile = composing.elements.get('mobileTextInput');
  mobile.dispatch('compositionstart');
  const composingResetCount = composing.inputs().filter((payload) => payload.action === 'reset').length;
  for (let index = 0; index < 20; index += 1) composing.Input.setActive(true);
  assert.equal(
    composing.inputs().filter((payload) => payload.action === 'reset').length,
    composingResetCount,
  );
  assert.equal(composing.Input.getDiagnosticState().recovery.state, 'idle');
  assert.equal(composing.elements.get('inputRecoveryNotice').hidden, true);

  const uncertain = loadRecoveryFixture();
  uncertain.Input._markMobileSurfaceUncertain('notice-test');
  assert.equal(uncertain.elements.get('inputRecoveryNotice').hidden, false);

  const healthyBlur = loadRecoveryFixture();
  healthyBlur.blur();
  const blurResets = healthyBlur.inputs().filter((payload) => payload.action === 'reset');
  assert.equal(blurResets.filter((payload) => payload.type === 'mouse').length, 0);
  assert.equal(blurResets.filter((payload) => payload.type === 'keyboard').length, 1);
  const beforeRepeatedActive = healthyBlur.inputs().length;
  for (let index = 0; index < 20; index += 1) healthyBlur.Input.setActive(true);
  assert.equal(healthyBlur.inputs().length, beforeRepeatedActive);
  healthyBlur.ack(blurResets[0]);
  assert.equal(healthyBlur.Input.getDiagnosticState().recovery.state, 'idle');
});

test('recovery notice distinguishes normal composition and ACK-pending drafts from invalidated drafts', () => {
  const composing = loadRecoveryFixture({ touchPoints: 5 });
  const composingInput = composing.elements.get('mobileTextInput');
  composingInput.dispatch('compositionstart');
  composingInput.value = 'normal-composition\u200b';
  composingInput.dispatch('compositionupdate');
  composingInput.dispatch('input');
  assert.equal(composing.Input.mobileTextInputAdapter.getSnapshot().composing, true);
  assert.equal(composing.Input.mobileTextInputAdapter.getSnapshot().hasPending, true);
  assert.equal(composing.Input.mobileTextInputAdapter.getSnapshot().deliveryUncertain, false);
  assert.equal(composing.elements.get('inputRecoveryNotice').hidden, true);
  assert.equal(composing.elements.get('inputRecoveryDraftBtn').hidden, true);
  composingInput.dispatch('compositionend');
  assert.equal(composing.elements.get('inputRecoveryNotice').hidden, true);

  const ackPending = loadRecoveryFixture({ touchPoints: 5 });
  ackPending.pointer('pointerdown');
  const ackPendingInput = ackPending.elements.get('mobileTextInput');
  ackPendingInput.value = 'ordinary-ack-pending\u200b';
  ackPendingInput.dispatch('input');
  const pendingSnapshot = ackPending.Input.mobileTextInputAdapter.getSnapshot();
  assert.equal(pendingSnapshot.hasPending, true);
  assert.equal(pendingSnapshot.deliveryUncertain, false);
  assert.equal(pendingSnapshot.status, 'pending');
  assert.equal(ackPending.elements.get('inputRecoveryNotice').hidden, true);
  assert.equal(ackPending.elements.get('inputRecoveryDraftBtn').hidden, true);

  const invalidated = loadRecoveryFixture({ touchPoints: 5 });
  invalidated.pointer('pointerdown');
  const invalidatedInput = invalidated.elements.get('mobileTextInput');
  invalidatedInput.value = 'retained-invalidated-draft\u200b';
  invalidatedInput.dispatch('input');
  invalidated.Input.mobileTextInputAdapter.invalidateContext('visibility-hidden');
  const invalidatedSnapshot = invalidated.Input.mobileTextInputAdapter.getSnapshot();
  assert.equal(invalidatedSnapshot.hasPending, true);
  assert.equal(invalidatedSnapshot.deliveryUncertain, true);
  assert.equal(invalidated.elements.get('inputRecoveryNotice').hidden, false);
  assert.equal(invalidated.elements.get('inputRecoveryDraftBtn').hidden, false);
  const beforeRetry = invalidated.inputs().length;
  assert.equal(invalidated.Input.mobileTextInputAdapter.retryPending(), false);
  assert.equal(invalidated.inputs().length, beforeRetry);
});

test('modal compositionend attributes its automatic commit and timeout to the DOM event', () => {
  const incidents = [];
  const h = loadRecoveryFixture({
    onIncident: (reason, identity) => incidents.push({ reason, identity }),
  });
  const modalButton = h.elements.get('textInputBtn');
  const modalInput = h.elements.get('remoteTextInput');
  const submitButton = h.elements.get('textInputSubmitBtn');

  modalButton.dispatch('click');
  modalInput.value = 'modal-composition';
  modalInput.dispatch('compositionstart');
  modalInput.dispatch('compositionend');

  const textWrites = h.writes().filter((payload) => (
    payload.type === 'keyboard' && payload.action === 'text'
  ));
  const initialTrace = h.trace.snapshot();
  const domIds = new Set(initialTrace.events
    .filter(({ stage }) => stage === 'dom-received')
    .map(({ eventId }) => eventId));
  const send = initialTrace.events.find(({ stage, action, accepted }) => (
    stage === 'transport-send' && action === 'text' && accepted === true
  ));

  assert.equal(textWrites.length, 1);
  assert.ok(send, 'compositionend must produce a traced text send');
  assert.equal(Number.isSafeInteger(send.eventId), true);
  assert.equal(domIds.has(send.eventId), true);
  assert.equal(h.Input._inputTraceContext, null);

  h.advance(3001);
  const timedOut = h.trace.snapshot();
  assert.equal(timedOut.counters.ackTimeoutCount, 1);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].reason, 'input-ack-timeout');

  // Automatic composition closes and clears the modal. A later submit click
  // is a new empty transaction and must not replay the prior write.
  modalButton.dispatch('click');
  submitButton.dispatch('click');
  assert.equal(h.writes().filter((payload) => (
    payload.type === 'keyboard' && payload.action === 'text'
  )).length, 1);
});

test('keyboard UI reflects effective vetoes instead of reporting raw READY', () => {
  const uncertain = loadRecoveryFixture();
  const uncertainDisplay = uncertain.elements.get('keyInputDisplay');
  assert.equal(uncertain.Input.keyboardController.getSnapshot().state, 'READY');
  uncertain.Input._markMobileSurfaceUncertain('ui-gate');
  uncertain.Input.updateKeyboardUI();
  assert.equal(uncertainDisplay.textContent, '键盘：阻塞');
  assert.equal(uncertainDisplay.dataset.state, 'BLOCKED');

  const unsupported = loadRecoveryFixture();
  const unsupportedDisplay = unsupported.elements.get('keyInputDisplay');
  assert.equal(unsupported.Input.keyboardController.getSnapshot().state, 'READY');
  unsupported.Input.setViewportInputSupported(false);
  unsupported.Input.updateKeyboardUI();
  assert.equal(unsupportedDisplay.textContent, '键盘：阻塞');
  assert.equal(unsupportedDisplay.dataset.state, 'BLOCKED');

  const healthy = loadRecoveryFixture();
  const healthyDisplay = healthy.elements.get('keyInputDisplay');
  healthy.Input.updateKeyboardUI();
  assert.equal(healthyDisplay.textContent, '键盘：就绪');
  assert.equal(healthyDisplay.dataset.state, 'READY');
});

test('a visible focus return recovers a parked surface without waiting for a media frame', () => {
  const h = loadRecoveryFixture();
  h.setDataChannelOpen(false);
  h.blur();
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'idle');
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);

  const beforeFocus = h.inputs().length;
  h.window.dispatch('focus');
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'waiting');
  const resets = h.inputs().slice(beforeFocus).filter((payload) => payload.action === 'reset');
  assert.equal(resets.length, 2);
  resets.forEach((payload) => h.ack(payload));
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
});

test('a cancelled drag enters uncertainty and recovers without replaying the drag', () => {
  const h = loadRecoveryFixture();
  h.pointer('pointerdown');
  h.pointer('pointercancel');
  const initial = h.inputs();
  const cancelledReset = initial.find((payload) => payload.type === 'mouse' && payload.action === 'reset');
  assert.ok(cancelledReset);
  assert.equal(h.Input.getDiagnosticState().surface.state, 'uncertain');

  assert.equal(h.Input.requestInputRecovery({ source: 'auto' }), true);
  const recoveryWrites = h.inputs().slice(initial.length);
  const recoveryResets = recoveryWrites.filter((payload) => payload.action === 'reset');
  assert.equal(recoveryResets.length, 1, 'the already-pending mouse reset is claimed');
  assert.ok(recoveryResets.some((payload) => payload.type === 'keyboard'));
  h.ack(cancelledReset);
  h.ack(recoveryResets.find((payload) => payload.type === 'keyboard'));
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);

  const freshStart = h.inputs().length;
  h.pointer('pointerdown');
  h.pointer('pointerup');
  assert.deepEqual(h.inputs().slice(freshStart).map((payload) => payload.action), ['down', 'up']);
});

test('wrong-epoch or old-attempt mouse reset ACK cannot clear the safety barrier', () => {
  const h = loadRecoveryFixture();
  h.pointer('pointerdown');
  h.blur();
  const reset = h.inputs().find((payload) => payload.type === 'mouse' && payload.action === 'reset');
  assert.ok(reset);

  assert.equal(h.Input.acceptMouseAck({
    schemaVersion: 2,
    inputType: 'mouse',
    inputIds: reset.inputIds,
    leaseEpoch: 8,
    appliedSeq: reset.seq,
    status: 'applied',
  }).status, 'stale');
  assert.equal(h.Input.getDiagnosticState().pendingMouseReset, true);

  h.WebRTC.currentConnectionAttemptId = 'recovery-attempt-old-ack';
  assert.equal(h.Input.acceptMouseAck({
    schemaVersion: 2,
    inputType: 'mouse',
    inputIds: reset.inputIds,
    leaseEpoch: 7,
    appliedSeq: reset.seq,
    status: 'applied',
  }).status, 'stale');
  assert.equal(h.Input.getDiagnosticState().pendingMouseReset, true);
});

test('a keyboard reset from an old attempt cannot unlock, while the new attempt gets new ownership', () => {
  const h = loadRecoveryFixture();
  h.Input.mobileTextInputAdapter.invalidateContext('attempt-change');
  assert.equal(h.Input.requestInputRecovery({source: 'auto'}), true);
  const oldResets = h.inputs().filter((payload) => payload.action === 'reset');
  const oldKeyboard = oldResets.find((payload) => payload.type === 'keyboard');
  assert.ok(oldKeyboard);

  h.WebRTC.currentConnectionAttemptId = 'recovery-attempt-2';
  h.WebRTC._mediaReadyConnectionAttemptId = 'recovery-attempt-2';
  h.Input.onConnectionAttemptChanged('recovery-attempt-2');
  assert.equal(h.Input.acceptKeyboardAck({
    schemaVersion: 2,
    inputType: 'keyboard',
    inputIds: oldKeyboard.inputIds,
    leaseEpoch: oldKeyboard.leaseEpoch,
    appliedSeq: oldKeyboard.seq,
    status: 'applied',
  }).status, 'stale');
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'idle');

  h.Input.setActive(true);
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'waiting');
  const currentResets = h.inputs().filter((payload) => payload.action === 'reset');
  const newResets = currentResets.slice(oldResets.length);
  const currentKeyboard = newResets.find((payload) => payload.type === 'keyboard');
  assert.notEqual(currentKeyboard.inputIds[0], oldKeyboard.inputIds[0]);
  assert.equal(currentKeyboard.payload.reason, 'transport-change');
  assert.equal(h.Input.keyboardTransport.getPendingReset().connectionAttemptId, 'recovery-attempt-2');
  assert.equal(h.Input.acceptKeyboardAck({
    schemaVersion: 2,
    inputType: 'keyboard',
    inputIds: oldKeyboard.inputIds,
    leaseEpoch: oldKeyboard.leaseEpoch,
    appliedSeq: oldKeyboard.seq,
    status: 'applied',
  }).status, 'stale');
  const currentMouse = newResets.find((payload) => payload.type === 'mouse');
  assert.ok(currentMouse);
  h.ack(currentMouse);
  h.ack(currentKeyboard);
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
  assert.equal(h.Input._getInputBudget().snapshot().pendingCount, 0);
});

test('a successful recovery closes its budget so a second same-session failure gets one new cycle', () => {
  const h = loadRecoveryFixture();
  h.Input.mobileTextInputAdapter.invalidateContext('first-failure');
  assert.equal(h.Input.requestInputRecovery({source: 'auto'}), true);
  let resets = h.inputs().filter((payload) => payload.action === 'reset');
  resets.forEach((payload) => h.ack(payload));
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered');
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);

  h.Input._markMobileSurfaceUncertain('second-failure');
  const beforeSecond = h.inputs().length;
  assert.equal(h.Input.setActive(true), undefined);
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'waiting');
  const secondResets = h.inputs().slice(beforeSecond)
    .filter((payload) => payload.action === 'reset');
  assert.equal(secondResets.length, 2);
  secondResets.forEach((payload) => h.ack(payload));
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'recovered');
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
});

test('failed reset releases once and waits for authoritative FREE before reacquiring', () => {
  const h = loadRecoveryFixture();
  h.Input._markMobileSurfaceUncertain('retry-needed');
  assert.equal(h.Input.requestInputRecovery({ source: 'auto' }), true);
  const mouse = h.inputs().find(p => p.type === 'mouse' && p.action === 'reset');
  h.ack(mouse, { status: 'execution-failed' });
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'failed');
  assert.equal(h.WebRTC.hasActiveControl(), false);
  const before = h.inputs().length;
  assert.equal(h.Input.requestInputRecovery({ source: 'user' }), false);
  h.advance(10000);
  assert.equal(h.inputs().length, before);
  assert.equal(h.sent.filter(e => e.event === 'control-release').length, 1);
  assert.equal(h.sent.filter(e => e.event === 'control-acquire').length, 0);
  h.WebRTC.handleControlState({ state: 'FREE', controller: false, hostOnline: true });
  h.WebRTC.handleControlState({ state: 'FREE', controller: false, hostOnline: true });
  assert.equal(h.sent.filter(e => e.event === 'control-acquire').length, 1);
});

test('mouse sequence-gap recovery rewinds once and sends only a new reset', () => {
  const h = loadRecoveryFixture();
  h.Input._markMobileSurfaceUncertain('sequence-gap');
  assert.equal(h.Input.requestInputRecovery({source: 'auto'}), true);
  const firstResets = h.inputs().filter((payload) => payload.action === 'reset');
  const firstMouse = firstResets.find((payload) => payload.type === 'mouse');
  const keyboardReset = firstResets.find((payload) => payload.type === 'keyboard');
  const ordinaryBeforeRecovery = h.inputs().filter((payload) => payload.action !== 'reset');
  assert.equal(h.Input.acceptMouseAck({
    schemaVersion: 2,
    inputType: 'mouse',
    inputIds: firstMouse.inputIds,
    leaseEpoch: 7,
    appliedSeq: 0,
    status: 'sequence-gap',
  }).status, 'sequence-gap');
  const retryMouse = h.inputs().filter((payload) => payload.type === 'mouse' && payload.action === 'reset').at(-1);
  assert.notEqual(retryMouse.inputIds[0], firstMouse.inputIds[0]);
  assert.equal(h.Input.getDiagnosticState().recovery.mouseConfirmed, false);
  assert.deepEqual(h.inputs().filter((payload) => payload.action !== 'reset'), ordinaryBeforeRecovery);

  h.ack(retryMouse);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  h.ack(keyboardReset);
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
  assert.equal(h.Input._recoveryCycle.mouseRetryUsed, true);
  assert.equal(h.Input.acceptMouseAck({
    schemaVersion: 2,
    inputType: 'mouse',
    inputIds: [firstMouse.inputIds[0]],
    leaseEpoch: 7,
    appliedSeq: 0,
    status: 'sequence-gap',
  }).status, 'stale');
});

test('a late ACK for the pre-blur gesture cannot satisfy the new recovery owner', () => {
  const h = loadRecoveryFixture();
  h.pointer('pointerdown');
  h.pointer('pointerup');
  const gestureWrites = h.inputs().filter((payload) => payload.action === 'down' || payload.action === 'up');
  assert.equal(gestureWrites.length, 2);
  h.blur();
  assert.equal(h.Input.requestInputRecovery({source: 'auto'}), true);
  const recoveryResets = h.inputs().filter((payload) => payload.action === 'reset');
  const mouseReset = recoveryResets.find((payload) => payload.type === 'mouse');
  const keyboardReset = recoveryResets.find((payload) => payload.type === 'keyboard');
  for (const gesture of gestureWrites) {
    assert.equal(h.Input.acceptMouseAck({
      schemaVersion: 2,
      inputType: 'mouse',
      inputIds: gesture.inputIds,
      leaseEpoch: 7,
      appliedSeq: gesture.seq,
      status: 'applied',
    }).status, 'stale');
  }
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'waiting');
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  h.ack(keyboardReset);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  h.ack(mouseReset);
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
});

test('an old cumulative gesture ACK cannot prune the current recovery reset owner', () => {
  const h = loadRecoveryFixture();
  h.pointer('pointerdown');
  h.pointer('pointerup');
  const oldUp = h.writes().find((payload) => payload.type === 'mouse' && payload.action === 'up');
  h.blur();
  assert.equal(h.Input.requestInputRecovery({ source: 'auto' }), true);
  const resets = h.writes().filter((payload) => payload.action === 'reset');
  const mouseReset = resets.filter((payload) => payload.type === 'mouse').at(-1);
  const keyboardReset = resets.filter((payload) => payload.type === 'keyboard').at(-1);

  assert.equal(h.ack(oldUp, { status: 'duplicate', appliedSeq: mouseReset.seq }).status, 'stale');
  assert.equal(h.ack(keyboardReset).status, 'applied');
  assert.equal(h.ack(mouseReset).status, 'applied');
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
});

test('a closed DataChannel uses a connected Socket for the dual reset and fresh writes', () => {
  const h = loadRecoveryFixture({channels: 'socket'});
  h.Input._markMobileSurfaceUncertain('socket-fallback');
  assert.equal(h.Input.requestInputRecovery({source: 'auto'}), true);
  const resets = h.inputs().filter((payload) => payload.action === 'reset');
  assert.equal(resets.length, 2);
  assert.equal(h.sent.filter(({event}) => event === 'dc').length, 0);
  assert.ok(resets.every((payload) => payload.type === 'mouse' || payload.type === 'keyboard'));
  h.ack(resets[0]);
  h.ack(resets[1]);
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);

  const freshStart = h.inputs().length;
  h.pointer('pointerdown');
  h.pointer('pointerup');
  const freshMouse = h.inputs().slice(freshStart);
  freshMouse.forEach((payload) => h.ack(payload));
  h.keydown();
  h.keyup();
  assert.deepEqual(h.inputs().slice(freshStart).map((payload) => (
    `${payload.type}:${payload.action}:${payload.payload?.phase || ''}`
  )), ['mouse:down:', 'mouse:up:', 'keyboard:key:down', 'keyboard:key:up']);
});

function moveReliableLedger(h) {
  const keyboard = h.Input.keyboardTransport.getSnapshot();
  const budget = h.Input._getInputBudget().snapshot();
  return {
    sequence: h.Input._desktopWriteSequence,
    pending: Array.from(h.Input._desktopWritePending.keys()),
    keyboardLastSent: keyboard.lastSent,
    keyboardPending: keyboard.pendingCount,
    budgetCount: budget.pendingCount,
    budgetBytes: budget.pendingBytes,
    deadline: h.Input._desktopWriteTimer,
  };
}

function quarantineAndRecoverForMove(h) {
  const dc = h.WebRTC.inputChannel;
  assert.equal(h.WebRTC.quarantineReliableInputChannel('test-selected-channel', dc), true);
  assert.equal(h.WebRTC._quarantinedInputChannel, dc);
  assert.equal(h.Input.requestInputRecovery({ source: 'user' }), true);
  const resets = h.inputs().filter((payload) => payload.action === 'reset');
  assert.equal(resets.length, 2);
  resets.forEach((payload) => h.ack(payload));
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
}

test('an open but silent reliable DataChannel recovers over Socket.IO without replaying clicks', () => {
  const h = loadRecoveryFixture();
  h.pointer('pointerdown');
  h.pointer('pointerup');
  const clicks = h.inputs().filter((payload) => ['down', 'up'].includes(payload.action));
  assert.equal(clicks.length, 2);
  const originalDc = h.WebRTC.inputChannel;
  h.advance(3100);
  h.Input.requestInputRecovery({ source: 'auto' });
  const mouseReset = h.inputs().filter((payload) => payload.type === 'mouse' && payload.action === 'reset').at(-1);
  assert.ok(mouseReset);
  assert.equal(h.sent.find((entry) => entry.payload === mouseReset)?.event, 'input');
  assert.equal(originalDc.readyState, 'open', 'recovery must not depend on a close event');
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);

  // Host never received the two clicks. Its sequence-gap ACK permits one
  // freshly identified reset at the authoritative prefix, not click replay.
  h.ack(mouseReset, { status: 'sequence-gap', appliedSeq: 0 });
  const retry = h.inputs().filter((payload) => payload.type === 'mouse' && payload.action === 'reset').at(-1);
  assert.equal(retry.seq, 1);
  assert.notDeepEqual(retry.inputIds, mouseReset.inputIds);
  h.ack(retry);
  const keyboardReset = h.inputs().filter((payload) => payload.type === 'keyboard' && payload.action === 'reset').at(-1);
  h.ack(keyboardReset);
  assert.equal(h.Input.getEffectiveInputGate().allowed, true);
  assert.equal(h.WebRTC._quarantinedInputChannel, originalDc);
  assert.equal(h.inputs().filter((payload) => ['down', 'up'].includes(payload.action)).length, 2);

  h.WebRTC.inputMoveChannel = { readyState: 'closed', bufferedAmount: 0 };
  const moveStart = h.sent.length;
  const beforeMove = moveReliableLedger(h);
  const moveId = h.Input.sendInput('mouse', 'move', { relX: .25, relY: .5, buttons: 0 });
  assert.ok(moveId);
  assert.equal(h.sent.slice(moveStart).filter((entry) => entry.event === 'dc').length, 0);
  const moves = h.sent.slice(moveStart).filter((entry) => entry.event === 'input');
  assert.equal(moves.length, 1);
  assert.equal(moves[0].payload.action, 'move');
  assert.equal(moves[0].payload.seq, undefined);
  assert.deepEqual(moveReliableLedger(h), beforeMove);

  const start = h.sent.length;
  h.pointer('pointerdown');
  h.pointer('pointerup');
  assert.equal(h.sent.slice(start).filter((entry) => entry.event === 'dc').length, 0);
  assert.equal(h.sent.slice(start).filter((entry) => entry.event === 'input').length, 2);
  h.inputs().slice(-2).forEach((payload) => h.ack(payload));
  h.Input.setKeyboardDataChannelAvailable(true);
  const keyboardStart = h.sent.length;
  h.keydown();
  h.keyup();
  assert.equal(h.sent.slice(keyboardStart).filter((entry) => entry.event === 'dc').length, 0);
  assert.equal(h.sent.slice(keyboardStart).filter((entry) => entry.event === 'input').length, 2);
});

for (const dedicated of ['missing', 'closed', 'alias']) {
  for (const bufferedAmount of [0, 4097]) {
    for (const connected of [true, false]) {
      test(`quarantined move fallback (${dedicated}, buffer=${bufferedAmount}, socket=${connected})`, () => {
        const h = loadRecoveryFixture({ latency: true });
        const dc = h.WebRTC.inputChannel;
        dc.bufferedAmount = bufferedAmount;
        h.WebRTC.inputMoveChannel = dedicated === 'alias' ? dc
          : dedicated === 'closed' ? { readyState: 'closed', bufferedAmount: 0 } : null;
        quarantineAndRecoverForMove(h);
        assert.equal(h.WebRTC._quarantinedInputChannel, dc);
        assert.equal(h.Input.getEffectiveInputGate().allowed, true);
        h.WebRTC.socket.connected = connected;
        h.LatencyMonitor.setScope(h.Input.latencyScope());
        const before = moveReliableLedger(h);
        const latencyBefore = h.LatencyMonitor.snapshot();
        const latencyPendingBefore = h.LatencyMonitor.hasPendingFrameInputs();
        const start = h.sent.length;

        const id = h.Input.sendInput('mouse', 'move', { relX: .25, relY: .5, buttons: 0 });

        assert.equal(h.sent.slice(start).filter((entry) => entry.event === 'dc').length, 0);
        const writes = h.sent.slice(start).filter((entry) => entry.event === 'input');
        assert.equal(writes.length, connected ? 1 : 0);
        if (connected) {
          assert.ok(id);
          assert.equal(writes[0].payload.action, 'move');
          assert.equal(writes[0].payload.inputIds[0], id);
          assert.equal(writes[0].payload.seq, undefined);
        } else {
          assert.equal(id, null);
        }
        assert.deepEqual(moveReliableLedger(h), before);
        assert.equal(h.LatencyMonitor.snapshot().outcomes.sent, latencyBefore.outcomes.sent + (connected ? 1 : 0));
        assert.equal(h.LatencyMonitor.hasPendingFrameInputs(), connected || latencyPendingBefore);
        if (!connected) assert.deepEqual(h.LatencyMonitor.snapshot(), latencyBefore);
      });
    }
  }
}

for (const selected of ['independent move', 'replacement reliable', 'healthy reliable']) {
  for (const bufferedAmount of [0, 4097]) {
    test(`move fallback preserves ${selected} channel and healthy drop (buffer=${bufferedAmount})`, () => {
      const h = loadRecoveryFixture();
      const original = h.WebRTC.inputChannel;
      const healthy = { readyState: 'open', bufferedAmount,
        send(json) { h.sent.push({ event: 'dc', channel: healthy, payload: JSON.parse(json) }); } };
      h.WebRTC.inputMoveChannel = null;
      if (selected === 'healthy reliable') {
        h.WebRTC.inputChannel = healthy;
      } else {
        quarantineAndRecoverForMove(h);
        assert.equal(h.WebRTC._quarantinedInputChannel, original);
        if (selected === 'independent move') h.WebRTC.inputMoveChannel = healthy;
        else h.WebRTC.inputChannel = healthy;
      }
      assert.equal(h.Input.getEffectiveInputGate().allowed, true);
      const before = moveReliableLedger(h);
      const start = h.sent.length;

      const id = h.Input.sendInput('mouse', 'move', { relX: .25, relY: .5, buttons: 0 });

      assert.ok(id);
      const writes = h.sent.slice(start);
      assert.equal(writes.filter((entry) => entry.event === 'input').length, 0);
      assert.equal(writes.filter((entry) => entry.event === 'dc').length, bufferedAmount > 4096 ? 0 : 1);
      if (bufferedAmount === 0) {
        assert.equal(writes[0].channel, healthy);
        assert.equal(writes[0].payload.action, 'move');
        assert.equal(writes[0].payload.seq, undefined);
      }
      assert.deepEqual(moveReliableLedger(h), before);
    });
  }
}

test('a Socket.IO ACK timeout does not quarantine a DataChannel that did not carry the write', () => {
  const h = loadRecoveryFixture({ channels: 'socket' });
  h.pointer('pointerdown');
  h.pointer('pointerup');
  h.WebRTC.inputChannel = { readyState: 'open', send() {} };
  h.advance(3100);
  assert.notEqual(h.WebRTC._quarantinedInputChannel, h.WebRTC.inputChannel);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
});

test('a retired DataChannel write timing out cannot quarantine its replacement', () => {
  const h = loadRecoveryFixture();
  h.pointer('pointerdown');
  h.pointer('pointerup');
  const replacement = { readyState: 'open', send() {} };
  h.WebRTC.inputChannel = replacement;
  h.advance(3100);
  assert.notEqual(h.WebRTC._quarantinedInputChannel, replacement);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
});

test('recovery does not claim success when both input transports are unavailable', () => {
  const h = loadRecoveryFixture({channels: 'none'});
  h.Input._markMobileSurfaceUncertain('all-transports-down');
  assert.equal(h.Input.requestInputRecovery({source: 'user'}), false);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'failed');
  assert.equal(h.Input.getDiagnosticState().recovery.retryAvailable, true);
  assert.equal(h.inputs().filter((payload) => payload.action === 'reset').length, 0);
});

test('a retained draft is visible through the fixed recovery UI without auto-send or reset', () => {
  const h = loadRecoveryFixture({touchPoints: 5});
  const mobile = h.elements.get('mobileTextInput');
  const dock = h.elements.get('mobileInputDock');
  const draftButton = h.elements.get('inputRecoveryDraftBtn');
  h.Input.mobileTextInputAdapter.onTransportState('blocked');
  mobile.value = 'local-draft';
  mobile.dispatch('input');
  const before = h.inputs().length;
  h.Input.setActive(true);
  const notice = h.elements.get('inputRecoveryNotice');
  assert.equal(notice.hidden, false);
  assert.equal(draftButton.hidden, false);
  assert.equal(h.elements.get('inputRecoveryRetryBtn').hidden, true);
  draftButton.dispatch('click');
  assert.equal(dock.hidden, false);
  assert.equal(mobile.value, 'local-draft');
  assert.equal(h.inputs().length, before);
  const release = h.elements.get('inputRecoveryControlBtn');
  assert.equal(release.hidden, false);
  assert.equal(release.textContent, '释放当前控制');
  release.dispatch('click');
  assert.equal(h.sent.filter(({ event }) => event === 'control-release').length, 1);
  assert.equal(mobile.value, 'local-draft');
  h.WebRTC.handleControlState({ state: 'REVOKING', controller: false, reason: 'released' });
  h.WebRTC.handleControlState({ state: 'FREE', controller: false, hostOnline: true });
  assert.equal(h.sent.filter(e => e.event === 'control-acquire').length, 0);
  release.dispatch('click');
  assert.equal(h.sent.filter(e => e.event === 'control-acquire').length, 1);
  h.WebRTC.pc = { connectionState: 'connected' };
  h.WebRTC.handleControlGrant({ controller: true, leaseId: 'new-after-explicit-release', leaseEpoch: 8 });
  assert.equal(mobile.value, 'local-draft');
  assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().deliveryUncertain, true);
  assert.equal(h.inputs().some(p => p.action === 'text'), false);
});

test('failed recovery keeps manual request-control reachable without replaying reset', () => {
  const h = loadRecoveryFixture();
  h.Input._markMobileSurfaceUncertain('ui-retry');
  h.Input.requestInputRecovery({ source: 'auto' });
  const mouse = h.inputs().find(p => p.type === 'mouse' && p.action === 'reset');
  h.ack(mouse, { status: 'execution-failed' });
  assert.equal(h.Input.getDiagnosticState().recovery.state, 'failed');
  assert.equal(h.elements.get('inputRecoveryControlBtn').hidden, false);
  assert.equal(h.elements.get('inputRecoveryRetryBtn').hidden, true);
  const before = h.inputs().length;
  h.elements.get('inputRecoveryRetryBtn').dispatch('click');
  assert.equal(h.inputs().length, before);
  assert.equal(h.document.activeElement, null);
});

test('desktop recovery keeps an explicit release and request-control action reachable', () => {
  const h = loadRecoveryFixture();
  const controlButton = h.elements.get('inputRecoveryControlBtn');
  h.Input._markMobileSurfaceUncertain('desktop-recovery-ui');

  assert.equal(controlButton.hidden, false);
  assert.equal(controlButton.textContent, '释放当前控制');
  assert.equal(h.sent.filter(({ event }) => event === 'control-release').length, 0);
  assert.equal(h.sent.filter(({ event }) => event === 'control-acquire').length, 0);

  // The first click only releases the current lease. It must not immediately
  // reacquire or replay the old pointer/keyboard context.
  controlButton.dispatch('click');
  assert.equal(h.WebRTC.hasActiveControl(), false);
  assert.equal(h.Input.activeControlLease, null);
  assert.equal(h.sent.filter(({ event }) => event === 'control-release').length, 1);
  assert.equal(h.sent.filter(({ event }) => event === 'control-acquire').length, 0);
  assert.equal(controlButton.hidden, false);
  assert.equal(controlButton.textContent, '请求控制');

  // A second, explicit click is the only action that asks the server for a
  // fresh lease.
  controlButton.dispatch('click');
  assert.equal(h.sent.filter(({ event }) => event === 'control-acquire').length, 1);
});


test('silent reliable keyboard DC is quarantined without replaying keys', () => {
  const h = loadRecoveryFixture();
  const dc = h.WebRTC.inputChannel;
  h.keydown(); h.keyup();
  const keys = () => h.inputs().filter(p => p.type === 'keyboard' && p.action === 'key');
  assert.equal(keys().length, 2);
  h.advance(3001);
  assert.equal(h.WebRTC._quarantinedInputChannel, dc);
  assert.equal(h.Input.getEffectiveInputGate().allowed, false);
  assert.equal(keys().length, 2);
  const resets = h.inputs().filter(p => p.action === 'reset');
  assert.equal(resets.filter(p => p.type === 'keyboard').length, 1);
  assert.equal(resets.filter(p => p.type === 'mouse').length, 1);
  assert.ok(resets.every(p => h.sent.find(e => e.payload === p)?.event === 'input'));
});

for (const [type, action, payload] of [['mouse', 'wheel', { deltaY: 1 }], ['command', 'copy', {}]]) {
  test(`silent reliable ${type}/${action} starts one dual reset`, () => {
    const h = loadRecoveryFixture();
    h.Input.sendInput(type, action, payload);
    h.advance(3001);
    assert.equal(h.WebRTC._quarantinedInputChannel, h.WebRTC.inputChannel);
    assert.equal(h.sent.filter(e => e.payload?.action === action).length, 1);
    assert.equal(h.inputs().filter(p => p.action === 'reset').length, 2);
  });
}

test('unordered move has no reliable deadline', () => {
  const h = loadRecoveryFixture();
  h.Input.sendInput('mouse', 'move', { x: 1, y: 1 });
  h.advance(3001);
  assert.equal(h.WebRTC._quarantinedInputChannel == null, true);
  assert.equal(h.inputs().filter(p => p.action === 'reset').length, 0);
});


for (const kind of ['socket', 'retired']) {
  test(`ordinary keyboard deadline cannot quarantine unrelated DC (${kind})`, () => {
    const h = loadRecoveryFixture({ channels: kind === 'socket' ? 'socket' : 'both' });
    h.keydown(); h.keyup();
    const replacement = { readyState: 'open', bufferedAmount: 0, send() {} };
    h.WebRTC.inputChannel = replacement;
    h.advance(3001);
    assert.notEqual(h.WebRTC._quarantinedInputChannel, replacement);
    assert.equal(h.Input.getEffectiveInputGate().allowed, false);
    assert.equal(h.inputs().filter(p => p.action === 'reset').length, 2);
  });
}

test('ACK source owns its pending DC write even when that DC is retired', () => {
  const h = loadRecoveryFixture();
  h.keydown(); h.keyup();
  const oldDC = h.WebRTC.inputChannel;
  const last = h.inputs().at(-1);
  const replacement = { readyState: 'open', bufferedAmount: 0, send() {} };
  h.WebRTC.inputChannel = replacement;
  const ack = { schemaVersion: 2, inputType: 'keyboard', inputIds: last.inputIds,
    leaseEpoch: last.leaseEpoch, appliedSeq: last.seq, status: 'applied' };
  h.WebRTC.acceptObservedInputAck(ack, { transport: 'datachannel', dataChannel: replacement });
  assert.equal(h.Input.keyboardTransport.getSnapshot().pendingCount, 2);
  h.WebRTC.acceptObservedInputAck(ack, { transport: 'datachannel', dataChannel: oldDC });
  assert.equal(h.Input.keyboardTransport.getSnapshot().pendingCount, 0);
  h.advance(4000);
  assert.equal(h.inputs().filter(p => p.action === 'reset').length, 0);
});

test('reset timeout releases once without recursively sending reset and retains the local draft', () => {
  const h = loadRecoveryFixture({ touchPoints: 5 });
  h.pointer('pointerdown');
  h.elements.get('mobileTextInputBtn').dispatch('click');
  const mobile = h.elements.get('mobileTextInput');
  mobile.value = 'keep-this-local-draft\u200b';
  mobile.dispatch('input');
  h.advance(3001);
  const resets = h.inputs().filter(p => p.action === 'reset').length;
  assert.equal(resets, 2);
  h.advance(3001);
  assert.equal(h.sent.filter(e => e.event === 'control-release').length, 1);
  assert.equal(h.inputs().filter(p => p.action === 'reset').length, resets);
  assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().hasPending, true);
  assert.equal(mobile.value.includes('keep-this-local-draft'), true);
  h.WebRTC.handleControlState({ state: 'FREE', controller: false, hostOnline: true });
  h.WebRTC.pc = { connectionState: 'connected' };
  h.WebRTC.handleControlGrant({ controller: true, leaseId: 'new-draft-lease', leaseEpoch: 8 });
  assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().hasPending, true);
  assert.equal(h.Input.mobileTextInputAdapter.getSnapshot().deliveryUncertain, true);
  assert.equal(h.inputs().some(p => p.action === 'text'), false);
});


test('ACK metadata reads actual pending before reset deletion and does not expire keyboard barriers', () => {
  const h = loadRecoveryFixture();
  h.pointer('pointerdown');
  h.blur();
  const resets = h.writes().filter(payload => payload.action === 'reset');
  assert.ok(resets.some(payload => payload.type === 'mouse'));
  assert.ok(resets.some(payload => payload.type === 'keyboard'));
  for (const reset of resets) {
    const ack = { schemaVersion: 2, inputType: reset.type, inputIds: reset.inputIds,
      leaseEpoch: reset.leaseEpoch, appliedSeq: reset.seq, status: 'applied' };
    const meta = h.Input.peekInputAckMetadata(ack);
    assert.equal(meta.action, 'reset');
    assert.equal(meta.matchedReliablePending, true);
    if (reset.type === 'keyboard') {
      const before = h.Input.keyboardTransport.getSnapshot();
      h.Input.keyboardTransport.peekAckMetadata(ack);
      assert.deepEqual(h.Input.keyboardTransport.getSnapshot(), before);
    }
    h.ack(reset);
    assert.equal(h.Input.peekInputAckMetadata(ack).matchedReliablePending, false);
  }
  const events = h.trace.snapshot().events.filter(event => event.stage === 'ack');
  assert.equal(events.filter(event => event.action === 'reset').length, resets.length);
});

test('unordered hints are payload free, bounded, pruned by scope/TTL and never reliable pending authority', () => {
  const h = loadRecoveryFixture();
  const Input = h.Input;
  const send = (id, action = 'move') => Input._recordInputTrace('transport-send', {
    inputType: 'pointer', action, transport: 'datachannel', reliable: false, accepted: true,
    inputIds: [id], payload: { text: 'PRIVATE_CANARY', relX: .9 },
  });
  for (let i = 0; i < 1000; i++) send(`hint-${i}`);
  assert.equal(Input._unorderedTraceSends.size, 256);
  assert.equal(JSON.stringify([...Input._unorderedTraceSends.values()]).includes('PRIVATE_CANARY'), false);
  const ack = id => ({ inputType: 'mouse', leaseEpoch: Input.activeControlLease.leaseEpoch, inputIds: [id] });
  assert.equal(Input.peekInputAckMetadata(ack('hint-0')).reliable, undefined);
  assert.equal(Input.peekInputAckMetadata(ack('hint-999')).reliable, false);
  assert.equal(Input.peekInputAckMetadata(ack('hint-999')).matchedReliablePending, false);
  assert.equal(Input.peekInputAckMetadata(ack('hint-999'), {
    transport: 'datachannel', dataChannel: {},
  }).reliable, undefined, 'old channel identity must retain an unknown trace');
  assert.equal(Input.peekInputAckMetadata({ ...ack('hint-999'), leaseEpoch: 999 }).reliable, undefined);
  assert.equal(Input.peekInputAckMetadata({ ...ack('hint-999'), inputIds: ['hint-999', 'unknown'] }).reliable, undefined);
  h.advance(3001);
  assert.equal(Input.peekInputAckMetadata(ack('hint-999')).late, true);
  h.advance(7000);
  assert.equal(Input.peekInputAckMetadata(ack('hint-999')).reliable, undefined);
  assert.equal(Input._unorderedTraceSends.size, 0);
  send('scope-hint');
  h.WebRTC.currentConnectionAttemptId = 'another-attempt';
  Input.peekInputAckMetadata(ack('scope-hint'));
  assert.equal(Input._unorderedTraceSends.size, 0);
});


for (const outcome of ['denied', 'selector-removed']) {
  test(`guarded admission ${outcome} retains a blocked local draft and cannot release input gates`, async () => {
    const h = loadRecoveryFixture({ touchPoints: 5 });
    const mobile = h.elements.get('mobileTextInput');
    h.WebRTC.freezeControl('signal-disconnect');
    mobile.value = 'guarded-retained-local-draft';
    mobile.dispatch('input');
    const retained = h.WebRTC._viewerAdmission = { mode: 'resume', generation: 'retained-generation' };
    h.window.location.search = '?wrdAdmission=vacant-only-v1';
    h.context.URLSearchParams = URLSearchParams;
    h.context.AbortController = AbortController;
    h.context.Auth = { getToken: () => 'fixture-token', getGeneration: () => 1, isVerified: () => true };
    h.context.sessionStorage = { getItem: () => null };
    let complete;
    const requests = [];
    h.context.fetch = (_url, options) => {
      requests.push(options);
      return new Promise((resolve) => { complete = resolve; });
    };
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'bounded-request.js'), 'utf8'), h.context);
    const writes = h.inputs().length;
    const pending = h.WebRTC.requestExplicitViewerAdmission();
    await Promise.resolve();
    assert.equal(requests.length, 1);
    assert.equal(JSON.parse(requests[0].body).initialPolicy, 'vacant-only-v1');
    if (outcome === 'selector-removed') h.window.location.search = '';
    complete({ ok: outcome !== 'denied', status: outcome === 'denied' ? 409 : 201,
      json: async () => ({ admission: { ticket: 'late-guarded-ticket' } }) });
    await assert.rejects(pending);
    assert.equal(requests.length, 1);
    assert.equal(h.WebRTC._viewerAdmission, retained);
    assert.equal(mobile.value, 'guarded-retained-local-draft');
    assert.equal(h.WebRTC.hasActiveControl(), false);
    assert.equal(h.Input.getEffectiveInputGate().allowed, false);
    assert.equal(h.inputs().length, writes, 'no reset, business-input replay or reacquire from an admission response');
    assert.equal(h.sent.filter(({ event }) => event === 'control-acquire').length, 0);
  });
}

test('real Chrome toolbar waits for both reset acknowledgements in either order', () => {
  for (const reverse of [true, false]) {
    const h = resetAckMirrorFixture();
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'chrome-layout.js'), 'utf8'), h.context);
    const status = h.document.getElementById('controlStatus');
    const text = h.document.getElementById('textInputBtn');
    const resets = reverse ? [...h.resets].reverse() : h.resets;
    h.WebRTC.updateControlUI();
    for (const reset of resets) {
      assert.match(status.textContent, /复位中/);
      assert.equal(text.disabled, true);
      h.ack(reset);
    }
    assert.equal(status.textContent, '已控制');
    assert.equal(text.disabled, false);
    assert.equal(h.Input.getEffectiveInputGate().allowed, true);
  }
});

test('a live read-only picture retains control recovery until a grant, in either paint order', () => {
  for (const alreadyReady of [false, true]) {
    const h = loadRecoveryFixture(), w = h.WebRTC;
    const lease = { ...w.controlState.lease };
    w.pc = { connectionState: 'connected', _wrdControlLease: lease };
    w.freezeControl('control-readonly', false);
    if (!alreadyReady) w._mediaReadyConnectionAttemptId = null;
    const loading = h.document.getElementById('loading');
    const retry = h.document.getElementById('recoveryRetryBtn');
    w.showRecoveryActions('control');
    for (let i = 0; i < 3; i++) w.markMediaAttemptReady();
    assert.equal(loading.classList.contains('hidden'), false);
    assert.equal(loading.classList.contains('is-control-wait'), true);
    assert.equal(retry.hidden, false);
    assert.equal(h.Input.getEffectiveInputGate().allowed, false);
    w.handleControlGrant({ controller: true, ...lease });
    assert.equal(retry.hidden, true);
    assert.equal(loading.classList.contains('hidden'), true);
    assert.equal(loading.classList.contains('is-control-wait'), false);
  }
});
