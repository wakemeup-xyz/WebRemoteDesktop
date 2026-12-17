const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const previousDiagDir = process.env.WRD_DIAG_DIR;
const diagnosticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-heartbeat-tests-'));
process.env.WRD_DIAG_DIR = diagnosticDir;
process.env.JWT_SECRET ||= 'heartbeat-test-secret';
process.env.VIEWER_ACCESS_PASSWORD ||= 'heartbeat-test-password';
process.env.HOST_SHARED_SECRET ||= 'heartbeat-test-host-secret';
test.after(() => {
  if (previousDiagDir === undefined) delete process.env.WRD_DIAG_DIR;
  else process.env.WRD_DIAG_DIR = previousDiagDir;
  fs.rmSync(diagnosticDir, { recursive: true, force: true });
});
const { setupSignaling, createRuntimeContext } = require('./signaling');
const { DesktopControlLease } = require('../lib/desktop-control-lease');
const { FakeSocket, makeIo } = require('./signaling-test-fixture');

function fixture({ capability = true, dropHeartbeat = false, ackDelay = 0,
  bufferedEngine = false, summaryThrows = false, ackTransform = value => value,
  scopeIdFactory = null } = {}) {
  let now = 0, nextTimer = 0, nextAck = 0;
  const timers = new Map(), ackTable = new Map(), callbacks = [], emitted = [], events = [];
  const setTimer = (fn, ms, repeat = 0) => {
    const id = ++nextTimer; timers.set(id, { fn, due: now + ms, repeat }); return id;
  };
  const scheduler = {
    setTimeout: (fn, ms) => setTimer(fn, ms), clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => setTimer(fn, ms, ms), clearInterval: id => timers.delete(id),
  };
  const advance = ms => {
    const target = now + ms;
    for (;;) {
      const entry = [...timers].filter(([, value]) => value.due <= target).sort((a, b) => a[1].due - b[1].due)[0];
      if (!entry) break;
      const [id, timer] = entry; now = timer.due;
      if (timer.repeat) timer.due += timer.repeat; else timers.delete(id);
      timer.fn();
    }
    now = target;
  };
  const runtime = createRuntimeContext();
  const lease = new DesktopControlLease({ now: () => now, makeLeaseId: () => 'PRIVATE_LEASE_CANARY' });
  const io = makeIo(runtime);
  setupSignaling(io, { runtimeContext: runtime, desktopControlLease: lease, now: () => now,
    controlHeartbeatNow: () => now, scheduler,
    logger: {}, structuredLogger: { info: value => {
      if (summaryThrows && value.event === 'control_heartbeat_observed') throw new Error('summary-sink-failure');
      events.push(value);
    } } });
  const host = new FakeSocket('heartbeat-host', 'host');
  host.handshake.auth.inputProtocolVersion = 2;
  io.connect(host);
  const handlers = new Map(), documentHandlers = new Map();
  let serverViewer, engineCloses = 0;
  const deliver = (event, payload) => (handlers.get(event) || []).forEach(handler => handler(payload));
  const route = (event, payload, ack) => {
    emitted.push({ event, payload });
    if (event === 'control-heartbeat'
      && (typeof dropHeartbeat === 'function' ? dropHeartbeat(payload) : dropHeartbeat)) return;
    serverViewer.listeners(event).forEach(handler => handler(payload, ack));
  };
  const client = {
    id: 'heartbeat-viewer-1', connected: true, auth: {},
    on(event, handler) { const values = handlers.get(event) || []; values.push(handler); handlers.set(event, values); },
    emit: route,
    timeout(ms) { return { emit(event, payload, callback) {
      const id = ++nextAck;
      const timer = setTimer(() => { ackTable.delete(id); callback(new Error('ack-timeout')); }, ms);
      ackTable.set(id, timer); callbacks.push(callback);
      route(event, payload, data => setTimer(() => {
        if (!ackTable.has(id)) return;
        timers.delete(timer); ackTable.delete(id); callback(null, ackTransform(data));
      }, typeof ackDelay === 'function' ? ackDelay(payload) : ackDelay));
    } }; },
    io: { engine: { close() {
      engineCloses += 1; client.connected = false;
      for (const timer of ackTable.values()) timers.delete(timer);
      ackTable.clear(); serverViewer.disconnect(); deliver('disconnect', 'transport close');
    } } },
  };
  if (bufferedEngine) {
    const { SocketWithoutUpgrade, Transport } = require('engine.io-client');
    const finishClose = client.io.engine.close;
    const engine = Object.create(SocketWithoutUpgrade.prototype);
    const transport = Object.create(Transport.prototype);
    Object.assign(transport, { readyState: 'open', writable: false, doClose() {} });
    Object.assign(engine, { readyState: 'open', writeBuffer: [{ type: 'message' }], upgrading: false,
      transport, _onClose() {
        if (engine.readyState === 'closed') return;
        engine.readyState = 'closed'; finishClose();
      } });
    transport.on('close', () => engine._onClose('transport close'));
    client.io.engine = engine;
  }
  const element = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, setAttribute() {} });
  const input = { activeControlLease: null, isActive: true, init() {}, resetKeyboard() {}, releasePointer() {},
    setControlLease(value) { this.activeControlLease = value; return true; },
    suspendControlLease() { if (!this.activeControlLease) return false; this.activeControlLease = null; return true; },
    setActive(value) { this.isActive = value; } };
  class ClockDate extends Date { static now() { return now; } }
  const context = { console: { log() {}, warn() {}, error() {} }, Date: ClockDate, performance: { now: () => now },
    ...scheduler, setTimeout: scheduler.setTimeout, clearTimeout: scheduler.clearTimeout,
    setInterval: scheduler.setInterval, clearInterval: scheduler.clearInterval,
    Input: input, localStorage: { getItem: () => null, setItem() {} },
    navigator: { userAgent: 'offline-heartbeat-test' }, updateLoadingText() {},
    window: { location: { origin: 'http://offline.invalid' }, addEventListener() {} },
    document: { hidden: false, body: element(), readyState: 'loading',
      getElementById: () => element(), addEventListener: (name, fn) => documentHandlers.set(name, fn) } };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../web-client/js/webrtc.js'), 'utf8')
    + '\nglobalThis.testWebRTC = WebRTC;', context);
  const viewer = context.testWebRTC;
  viewer._heartbeatScopeIdFactory = scopeIdFactory;
  Object.assign(viewer, { socket: client, currentConnectionAttemptId: 'heartbeat-attempt', connectionAttemptSequence: 1,
    pc: { connectionState: 'connected', close() {} }, hasPaintedFrame: true, uiPhase: 'connected' });
  for (const name of ['updateControlUI', 'renderPortSearchStatus', 'applyHostCapabilities', 'requestControl',
    'ensureMediaActiveIfVisible', 'replayMediaActivityIntent', 'reconcileConfiguredControlMedia']) viewer[name] = () => {};
  viewer.ensureDesktopSessionState = () => null;
  viewer.syncDesktopInputGate = () => { input.isActive = viewer.hasActiveControl() && client.connected; };
  viewer.setUiPhase = value => { viewer.uiPhase = value; };
  viewer.isInboundVideoHealthy = () => true;
  viewer.setupSocketListeners();
  function connectServer(id, resume = false) {
    const socket = new FakeSocket(id, 'viewer');
    socket.handshake.auth.inputProtocolVersion = 2;
    socket.handshake.auth.viewerSessionId = 'heartbeat-browser-session';
    if (resume) socket.handshake.auth.viewerAdmission = viewer._viewerAdmission;
    const emit = socket.emit.bind(socket);
    socket.emit = (event, data, ack) => {
      emit(event, data, ack);
      if (event === 'connected' && capability !== true) {
        data = { ...data, controlHeartbeatAckVersion: capability };
        if (capability === false) delete data.controlHeartbeatAckVersion;
      }
      deliver(event, data); return true;
    };
    serverViewer = socket; client.id = id; client.connected = true;
    if (resume) deliver('connect');
    io.connect(socket);
    return socket;
  }
  connectServer(client.id);
  serverViewer.trigger('control-acquire', { requestId: 'heartbeat-grant' });
  const transition = host.sent.find(value => value.event === 'control-transition').data;
  host.trigger('control-transition-ack', { leaseEpoch: transition.leaseEpoch, status: 'applied' });
  const grant = serverViewer.sent.find(value => value.event === 'control-grant').data;
  return { viewer, client, input, context, host, lease, emitted, events, callbacks, timers, ackTable, grant, deliver,
    advance, now: () => now, engineCloses: () => engineCloses, serverViewer: () => serverViewer,
    reconnect() {
      connectServer('heartbeat-viewer-2', true);
      const rebind = host.sent.filter(value => value.event === 'viewer-session-rebind').at(-1);
      assert.ok(rebind, 'normal reconnect must wait for formal Host rebind');
      assert.equal(viewer.hasActiveControl(), false);
      rebind.ack(null, { status: 'applied' });
    },
  };
}

test('confirmed heartbeat capability repairs an open but stalled uplink before lease expiry through formal rebind', () => {
  const h = fixture({ dropHeartbeat: true });
  assert.equal(h.viewer.hasActiveControl(), true);
  h.advance(2499); assert.equal(h.engineCloses(), 0);
  h.advance(1); assert.equal(h.engineCloses(), 0);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 1);
  h.advance(2999); assert.equal(h.engineCloses(), 0);
  h.advance(1); assert.equal(h.engineCloses(), 1);
  assert.equal(h.lease.snapshot().state, 'ACTIVE', 'recovery must start before the unchanged 12s TTL');
  assert.equal(h.input.isActive, false);
  assert.equal(h.viewer._signalRecoveryPending, true);
  h.advance(100); h.reconnect();
  assert.equal(h.viewer.controlState.lease.leaseEpoch, h.grant.leaseEpoch);
  assert.equal(h.viewer.controlState.lease.leaseId, h.grant.leaseId);
});

test('heartbeat evidence separates scheduling delays, page visibility and queuing without retaining packets', () => {
  const h = fixture({ dropHeartbeat: true });
  h.advance(2500);
  const first = h.viewer.getControlHeartbeatSnapshot().lastFailure;
  assert.equal(first.sendGapMs, null);
  assert.equal(first.tickDelayMs, null);
  assert.equal(first.sendBufferedBytes, null);
  const engine = h.client.io.engine;
  engine.writeBuffer = [{ data: 'PRIVATE_PACKET_CANARY' }];
  engine.transport = { name: 'websocket', ws: { bufferedAmount: 222 } };
  h.context.document.hidden = true;
  h.context.performance.now = () => h.now() + 400;
  h.advance(500);
  const current = h.viewer.getControlHeartbeatSnapshot();
  assert.equal(current.hiddenAtSend, true);
  assert.equal(current.sendGapMs, 3400);
  assert.equal(current.tickDelayMs, 400);
  assert.equal(current.sendTransport, 'websocket');
  assert.equal(current.sendQueuedPackets, 1);
  assert.equal(current.sendBufferedBytes, 222);
  engine.writeBuffer.push({});
  engine.transport.ws.bufferedAmount = 333;
  h.context.performance.now = () => h.now() + 500;
  h.advance(2500);
  const failure = h.viewer.getControlHeartbeatSnapshot().lastFailure;
  assert.equal(failure.hiddenAtTimeout, true);
  assert.equal(failure.timeoutDelayMs, 100);
  assert.equal(failure.timeoutQueuedPackets, 2);
  assert.equal(failure.timeoutBufferedBytes, 333);
  assert.equal(failure.sendBufferedBytes, 222);
  assert.doesNotMatch(JSON.stringify(failure), /PRIVATE_PACKET_CANARY/);
  assert.equal(h.engineCloses(), 0);
  Object.defineProperty(engine, 'writeBuffer', { get() { throw Error('observer unavailable'); } });
  h.advance(3000);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().lastFailure.currentScopeSequence, 3);
});

test('non-draining Engine.IO write buffer cannot trap heartbeat recovery in graceful closing', () => {
  const h = fixture({ dropHeartbeat: true, bufferedEngine: true });
  h.advance(5500);
  assert.equal(h.client.io.engine.readyState, 'closed');
  assert.equal(h.engineCloses(), 1);
  assert.equal(h.viewer._signalRecoveryPending, true);
  assert.equal(h.lease.snapshot().state, 'ACTIVE');
});

test('legacy capability fallback keeps old behavior and reproduces the 12s loss without a new reconnect', () => {
  const h = fixture({ capability: false, dropHeartbeat: true });
  h.advance(11999); assert.equal(h.lease.snapshot().state, 'ACTIVE');
  h.advance(1); assert.equal(h.lease.snapshot().state, 'REVOKING');
  assert.equal(h.engineCloses(), 0);
  assert.equal(h.viewer.hasActiveControl(), false);
});

test('valid heartbeat ACK at 2400ms keeps one pending request and never reconnects', () => {
  const h = fixture({ ackDelay: 2400 });
  for (let index = 0; index < 10; index++) {
    h.advance(2400); assert.equal(h.engineCloses(), 0); assert.ok(h.ackTable.size <= 1);
    h.advance(600); assert.ok(h.ackTable.size <= 1);
  }
  assert.equal(h.lease.snapshot().state, 'ACTIVE');
  assert.equal(h.viewer.getControlHeartbeatSnapshot().timeouts, 0);
});

test('one missed heartbeat followed by a valid ACK records the miss without reconnecting', () => {
  const h = fixture({ ackDelay: payload => payload.heartbeatSeq === 1 ? 2600 : 0 });
  h.advance(2500);
  assert.equal(h.engineCloses(), 0);
  assert.equal(h.ackTable.size, 0);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 1);
  h.advance(500);
  const snapshot = h.viewer.getControlHeartbeatSnapshot();
  assert.equal(snapshot.consecutiveTimeouts, 0);
  assert.equal(snapshot.timeouts, 1);
  assert.equal(snapshot.lastFailure.consecutiveTimeouts, 1);
  assert.equal(snapshot.reconnectThreshold, 2);
  assert.equal(h.serverViewer()._wrdControlHeartbeatObservation.accepted, 2,
    'the first missed ACK still renewed the real Server lease');
  h.advance(12000);
  assert.equal(h.engineCloses(), 0);
  assert.equal(h.lease.snapshot().state, 'ACTIVE');
});

test('deadline and late ACK can close the engine only once and cannot revive retired scope', () => {
  const h = fixture({ ackDelay: 2600 });
  const callback = h.callbacks[0];
  h.advance(2500); assert.equal(h.engineCloses(), 0); assert.equal(h.ackTable.size, 0);
  h.advance(500); assert.equal(h.ackTable.size, 1);
  callback(null, { schemaVersion: 1, status: 'accepted', heartbeatSeq: 1, leaseEpoch: h.grant.leaseEpoch,
    connectionAttemptId: 'heartbeat-attempt', connectionAttemptSequence: 1 });
  assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 1);
  assert.equal(h.ackTable.size, 1, 'late ACK cannot retire the next heartbeat');
  h.advance(2500);
  assert.equal(h.engineCloses(), 1); assert.equal(h.viewer.hasActiveControl(), false);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().lastFailure.consecutiveTimeouts, 2);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().lastFailure.currentScopeSequence, 2);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().lastFailure.lastAcknowledgedSequence, null);
  const serverSummary = h.events.filter(event => event.event === 'control_heartbeat_observed').at(-1).meta;
  assert.equal(serverSummary.lastAcceptedHeartbeatSeq, 2);
  assert.equal(serverSummary.lastAckEnqueuedHeartbeatSeq, 2);
  assert.equal(serverSummary.scopeAttemptSequence, 1);
});

for (const change of ['socket-id', 'socket-object', 'attempt', 'attempt-sequence', 'lease-object']) {
  test(`heartbeat callback from an old ${change} cannot repair or reconnect the current scope`, () => {
    const h = fixture({ ackDelay: 2400 });
    if (change === 'socket-id') h.client.id = 'retired-socket-id';
    if (change === 'socket-object') h.viewer.socket = { ...h.client };
    if (change === 'attempt') h.viewer.currentConnectionAttemptId = 'new-attempt';
    if (change === 'attempt-sequence') h.viewer.connectionAttemptSequence++;
    if (change === 'lease-object') h.viewer.controlState.lease = { ...h.viewer.controlState.lease };
    h.advance(3000);
    assert.equal(h.engineCloses(), 0);
    assert.equal(h.viewer.getControlHeartbeatSnapshot().acknowledged, 0);
  });
}

test('mismatched ACK does not cancel the original deadline or extend its 2500ms budget', () => {
  const h = fixture({ ackDelay: 100, ackTransform: ack => ({ ...ack, heartbeatSeq: ack.heartbeatSeq + 1 }) });
  h.advance(2499); assert.equal(h.engineCloses(), 0);
  h.advance(1); assert.equal(h.engineCloses(), 0);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 1);
  h.advance(2999); assert.equal(h.engineCloses(), 0);
  h.advance(1); assert.equal(h.engineCloses(), 1);
});

test('explicit rejection preserves fail-closed control behavior without automatic reconnect', () => {
  const h = fixture({ ackDelay: 2000 });
  h.client.emit('control-heartbeat', { leaseId: 'wrong-lease', leaseEpoch: h.grant.leaseEpoch });
  assert.equal(h.viewer.hasActiveControl(), false);
  h.advance(3000); assert.equal(h.engineCloses(), 0);
});

test('scoped heartbeat carries a secure scope and accepts a matching ACK', () => {
  const scopeId = '0123456789abcdef0123456789abcdef';
  const h = fixture({ scopeIdFactory: () => scopeId });
  const scope = h.viewer._controlHeartbeatScope;
  const heartbeat = h.emitted.find(row => row.event === 'control-heartbeat').payload;
  assert.equal(heartbeat.heartbeatScopeVersion, 1);
  assert.equal(heartbeat.heartbeatScopeId, scopeId);
  assert.equal(scope.heartbeatScopeId, scopeId);
  h.advance(0);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().heartbeatScopeIdPresent, true);
  assert.equal(h.viewer.hasActiveControl(), true);
});

test('server echoes only the scoped heartbeat identity on a scoped rejection', () => {
  const scopeId = '11111111111111111111111111111111';
  const h = fixture({ scopeIdFactory: () => scopeId });
  const scope = h.viewer._controlHeartbeatScope;
  h.client.emit('control-heartbeat', {
    leaseId: 'wrong-lease', leaseEpoch: scope.lease.leaseEpoch,
    heartbeatAckVersion: 1, heartbeatScopeVersion: 1, heartbeatScopeId: scopeId,
    heartbeatSeq: scope.sequence, connectionAttemptId: scope.attempt,
    connectionAttemptSequence: scope.attemptSequence,
  });
  const rejection = h.serverViewer().sent.filter(entry => entry.event === 'control-heartbeat-rejected').at(-1)?.data;
  assert.equal(rejection.schemaVersion, 1);
  assert.equal(rejection.heartbeatScopeVersion, 1);
  assert.equal(rejection.heartbeatScopeId, scopeId);
  assert.equal(rejection.heartbeatSeq, scope.sequence);
  assert.equal(rejection.leaseEpoch, scope.lease.leaseEpoch);
  assert.equal(rejection.connectionAttemptId, scope.attempt);
  assert.equal(rejection.leaseId, undefined);
});

test('server echoes a scoped identity even when the request belongs to an old attempt', () => {
  const scopeId = '22222222222222222222222222222222';
  const h = fixture({ scopeIdFactory: () => scopeId });
  const scope = h.viewer._controlHeartbeatScope;
  h.client.emit('control-heartbeat', {
    leaseId: 'old-lease-token', leaseEpoch: scope.lease.leaseEpoch,
    heartbeatAckVersion: 1, heartbeatScopeVersion: 1, heartbeatScopeId: scopeId,
    heartbeatSeq: 1, connectionAttemptId: 'old-heartbeat-attempt', connectionAttemptSequence: 1,
  });
  const rejection = h.serverViewer().sent.filter(entry => entry.event === 'control-heartbeat-rejected').at(-1)?.data;
  assert.equal(rejection.heartbeatScopeId, scopeId);
  assert.equal(rejection.connectionAttemptId, 'old-heartbeat-attempt');
  h.deliver('control-heartbeat-rejected', rejection);
  assert.equal(h.viewer.hasActiveControl(), true);
  assert.ok(h.viewer.getControlHeartbeatSnapshot().staleRejections >= 1);
});

test('a matching scoped heartbeat rejection freezes only the current scope', () => {
  const scopeId = 'fedcba9876543210fedcba9876543210';
  const h = fixture({ scopeIdFactory: () => scopeId });
  const scope = h.viewer._controlHeartbeatScope;
  h.deliver('control-heartbeat-rejected', {
    schemaVersion: 1, heartbeatScopeVersion: 1, heartbeatScopeId: scopeId,
    heartbeatSeq: scope.sequence, leaseEpoch: scope.lease.leaseEpoch,
    connectionAttemptId: scope.attempt, connectionAttemptSequence: scope.attemptSequence,
    reason: 'unauthorized',
  });
  assert.equal(h.viewer.hasActiveControl(), false);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().rejected, 1);
});

test('a stale scoped rejection cannot freeze a successor heartbeat scope', () => {
  const ids = ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'];
  const h = fixture({ scopeIdFactory: () => ids.shift() });
  const oldScope = h.viewer._controlHeartbeatScope;
  h.viewer.stopControlHeartbeat();
  h.viewer.startControlHeartbeat();
  const current = h.viewer._controlHeartbeatScope;
  assert.notEqual(current.heartbeatScopeId, oldScope.heartbeatScopeId);
  h.deliver('control-heartbeat-rejected', {
    schemaVersion: 1, heartbeatScopeVersion: 1, heartbeatScopeId: oldScope.heartbeatScopeId,
    heartbeatSeq: oldScope.sequence, leaseEpoch: oldScope.lease.leaseEpoch,
    connectionAttemptId: oldScope.attempt, connectionAttemptSequence: oldScope.attemptSequence,
    reason: 'unauthorized',
  });
  assert.equal(h.viewer.hasActiveControl(), true);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().staleRejections, 1);
});

test('a partial scoped rejection fails closed instead of being treated as stale', () => {
  const scopeId = '33333333333333333333333333333333';
  const h = fixture({ scopeIdFactory: () => scopeId });
  h.deliver('control-heartbeat-rejected', {
    schemaVersion: 1, heartbeatScopeVersion: 1, heartbeatScopeId: scopeId,
    heartbeatSeq: 1, reason: 'unauthorized',
  });
  assert.equal(h.viewer.hasActiveControl(), false);
});

test('a malformed full scoped rejection fails closed instead of being treated as stale', () => {
  const h = fixture({ scopeIdFactory: () => '44444444444444444444444444444444' });
  const scope = h.viewer._controlHeartbeatScope;
  h.deliver('control-heartbeat-rejected', {
    schemaVersion: 1, heartbeatScopeVersion: 1, heartbeatScopeId: 'bad-scope',
    heartbeatSeq: 1, leaseEpoch: scope.lease.leaseEpoch,
    connectionAttemptId: scope.attempt, connectionAttemptSequence: scope.attemptSequence,
    reason: 'unauthorized',
  });
  assert.equal(h.viewer.hasActiveControl(), false);
});

for (const inactive of ['hidden', 'manual-disconnect', 'superseded', 'pagehide']) {
  test(`${inactive} cannot trigger an automatic heartbeat reconnect`, () => {
    const h = fixture({ dropHeartbeat: true });
    if (inactive === 'hidden') h.context.document.hidden = true;
    if (inactive === 'manual-disconnect') h.viewer.manualDisconnect = true;
    if (inactive === 'superseded') h.viewer._superseded = true;
    if (inactive === 'pagehide') h.viewer._pageLifecycleHidden = true;
    h.advance(9000); assert.equal(h.engineCloses(), 0); assert.ok(h.ackTable.size <= 1);
    assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 0);
  });
}

test('repeated grants retain one heartbeat interval and ACK request, and summaries contain no lease token', () => {
  const h = fixture({ ackDelay: 2400 });
  for (let index = 0; index < 100; index++) h.viewer.handleControlGrant(h.grant);
  assert.equal(h.ackTable.size, 1);
  assert.equal(h.timers.size, 4, 'two intervals, one Socket.IO deadline and one simulated network delivery');
  h.advance(2400);
  const snapshot = h.viewer.getControlHeartbeatSnapshot();
  assert.equal(snapshot.acknowledged, 1);
  assert.equal(JSON.stringify(snapshot).includes('PRIVATE_LEASE_CANARY'), false);
  assert.equal(JSON.stringify(h.events).includes('PRIVATE_LEASE_CANARY'), false);
});

test('late capability welcome on active control binds the attempt before its first confirmed heartbeat', () => {
  const h = fixture({ capability: false });
  h.deliver('connected', { hostOnline: true, controlHeartbeatAckVersion: 1 });
  h.advance(0);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().acknowledged, 1);
  assert.equal(h.engineCloses(), 0);
  const events = h.emitted.map(row => row.event);
  assert.equal(events.at(-2), 'connection-attempt-bind');
  assert.equal(events.at(-1), 'control-heartbeat');
});

for (const capability of ['1', 2, null]) {
  test(`capability ${JSON.stringify(capability)} does not enable the new ACK watchdog`, () => {
    const h = fixture({ capability });
    h.advance(15000);
    assert.equal(h.engineCloses(), 0);
    assert.equal(h.ackTable.size, 0);
    assert.equal(h.lease.snapshot().state, 'ACTIVE');
  });
}

test('server withholds positive ACK for wrong attempt metadata and ignores malformed heartbeat bodies', () => {
  const h = fixture();
  h.advance(0);
  const handler = h.serverViewer().listeners('control-heartbeat')[0];
  const observation = h.serverViewer()._wrdControlHeartbeatObservation;
  const received = observation.received;
  for (const value of [null, [], 'invalid']) assert.doesNotThrow(() => handler(value, () => assert.fail('malformed ACK')));
  assert.equal(observation.received, received);
  let acknowledgements = 0;
  handler({ ...h.grant, heartbeatAckVersion: 1, heartbeatSeq: 2,
    connectionAttemptId: 'retired-attempt', connectionAttemptSequence: 1 }, () => acknowledgements++);
  assert.equal(acknowledgements, 0);
});

test('a new grant cannot attribute an older lease ACK sequence when the new ACK enqueue throws', () => {
  const h = fixture({ dropHeartbeat: true });
  const socket = h.serverViewer();
  const handler = socket.listeners('control-heartbeat')[0];
  const heartbeat = lease => ({ ...lease, heartbeatAckVersion: 1, heartbeatSeq: 9,
    connectionAttemptId: 'heartbeat-attempt', connectionAttemptSequence: 1 });
  handler(heartbeat(h.grant), () => {});
  const observation = socket._wrdControlHeartbeatObservation;
  assert.equal(observation.lastAckEnqueuedHeartbeatSeq, 9);
  socket.emit = FakeSocket.prototype.emit.bind(socket);
  h.client.emit('control-release', { reason: 'test-new-grant' });
  h.host.trigger('control-transition-ack', {
    leaseEpoch: h.host.sent.filter(row => row.event === 'control-transition').at(-1).data.leaseEpoch,
    status: 'applied',
  });
  h.client.emit('control-acquire', { requestId: 'same-attempt-new-grant' });
  h.host.trigger('control-transition-ack', {
    leaseEpoch: h.host.sent.filter(row => row.event === 'control-transition').at(-1).data.leaseEpoch,
    status: 'applied',
  });
  const grant = socket.sent.filter(row => row.event === 'control-grant').at(-1).data;
  assert.notEqual(grant.leaseEpoch, h.grant.leaseEpoch);
  assert.doesNotThrow(() => handler({ ...heartbeat(grant), heartbeatSeq: 1 }, () => {
    throw new Error('new-lease-ack-enqueue-failed');
  }));
  assert.equal(observation.leaseEpoch, grant.leaseEpoch);
  assert.equal(observation.scopeAttemptSequence, 1);
  assert.equal(observation.lastAcceptedHeartbeatSeq, 1);
  assert.equal(observation.lastAckEnqueuedHeartbeatSeq, null);
  assert.equal(observation.ackEnqueued, 1);
});

test('duplicate malformed callbacks retain one remainder timer and the original deadline', () => {
  const h = fixture({ ackDelay: 100, ackTransform: ack => ({ ...ack, leaseEpoch: ack.leaseEpoch + 1 }) });
  h.advance(100);
  const count = h.timers.size;
  for (let index = 0; index < 100; index++) h.callbacks[0](null, { status: 'invalid' });
  assert.equal(h.timers.size, count);
  h.advance(2400); assert.equal(h.engineCloses(), 0);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 1);
  h.advance(3000); assert.equal(h.engineCloses(), 1);
  const snapshot = h.viewer.getControlHeartbeatSnapshot();
  assert.equal(snapshot.lastFailure.reason, 'ack-timeout');
  assert.equal(snapshot.lastFailure.timeouts, 2);
  assert.equal(snapshot.lastFailure.consecutiveTimeouts, 2);
  assert.equal(snapshot.lastFailureAgeMs, 0);
});

test('a new heartbeat scope resets its streak while a retired ACK cannot clear the new streak', () => {
  const h = fixture({ dropHeartbeat: true });
  const oldCallback = h.callbacks[0];
  h.advance(2500);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 1);
  h.viewer.controlState.lease = { ...h.viewer.controlState.lease };
  h.viewer.startControlHeartbeat();
  assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 0);
  oldCallback(null, { schemaVersion: 1, status: 'accepted', heartbeatSeq: 1, leaseEpoch: h.grant.leaseEpoch,
    connectionAttemptId: 'heartbeat-attempt', connectionAttemptSequence: 1 });
  h.advance(2500);
  assert.equal(h.engineCloses(), 0);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 1);
});

test('a hidden timeout breaks the visible timeout streak before the page returns', () => {
  const h = fixture({ dropHeartbeat: true });
  h.advance(2500);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 1);
  h.context.document.hidden = true;
  h.advance(3000);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 0);
  h.context.document.hidden = false;
  h.advance(3000);
  assert.equal(h.engineCloses(), 0);
  assert.equal(h.viewer.getControlHeartbeatSnapshot().consecutiveTimeouts, 1);
});

test('control heartbeat summary sink errors cannot interrupt lease expiry or normal cleanup', () => {
  const h = fixture({ capability: false, dropHeartbeat: true, summaryThrows: true });
  assert.doesNotThrow(() => h.advance(12000));
  assert.equal(h.lease.snapshot().state, 'REVOKING');
  assert.equal(h.viewer.hasActiveControl(), false);
  assert.doesNotThrow(() => h.serverViewer().disconnect());
});
