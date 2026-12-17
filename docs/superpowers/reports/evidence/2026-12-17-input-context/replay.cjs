'use strict';
// Historical reproduction for caa1494. These assertions describe the defect.
// This file is evidence, not a test to run against a future fix.
// Offline only. No real sockets, media, timers, native input, users or stored logs.
// A fake Host applies transitions. The expiration cases keep the same socket
// with no periodic renewal. The pointer case separately simulates a disconnect.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const repo = path.resolve(__dirname, '../../../../..');
const dir = path.join(repo, 'web-client/js');
const report = console.log;
const sandbox = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wrd-replay-'));
process.env.WRD_DIAG_DIR = sandbox;
process.on('exit', () => fs.rmSync(sandbox, { recursive: true, force: true }));
for (const k of ['JWT_SECRET', 'VIEWER_ACCESS_PASSWORD', 'HOST_SHARED_SECRET']) {
  process.env[k] = require('node:crypto').randomUUID();
}
const {FakeSocket, makeIo, resetConnections} = require(path.join(repo, 'signal-server/websocket/signaling-test-fixture'));
const {setupSignaling} = require(path.join(repo, 'signal-server/websocket/signaling'));
const fixture = fs.readFileSync(path.join(dir, 'input-recovery.test.js'), 'utf8');
const stop = fixture.indexOf('function resetAckMirrorFixture(');
assert.ok(stop > 0, 'fixture boundary changed');
// The real Signal lease starts at 1. Match only the synthetic fixture bootstrap.
// Viewer and Signal implementation sources are loaded unchanged.
const boot = fixture.slice(0, stop).replace('leaseEpoch: 7', 'leaseEpoch: 1');
const make = require('node:vm').compileFunction(boot + '\nreturn loadRecoveryFixture;', ['require', '__dirname'])(require, dir);
const acquisitions = h => h.sent.filter(p => p.event === 'control-acquire');
const message = h => h.elements.get('inputRecoveryNoticeText').textContent;
function stable(mode) {
  const h = make();
  const w = h.WebRTC, s = w.socket, initial = h.Input.activeControlLease;
  const handlers = {};
  w.networkMode = mode;
  w.serverConfig = { turnConfigured: true, iceServers: [{ urls: 'turn:offline.invalid' }] };
  s.id = 'fixture';
  s.on = (event,fn) => { handlers[event] = fn; };
  h.context.updateLoadingText = () => {};
  h.context.RTCPeerConnection = class {
    constructor() { this.connectionState = 'new'; }
    close() { this.connectionState = 'closed'; }
    restartIce() {}
    createDataChannel() { return {readyState:'connecting',close(){}}; }
  };
  w.pc = new h.context.RTCPeerConnection();
  w.pc.connectionState = 'connected';
  w.setupSocketListeners();
  resetConnections();
  let now = 0, tick;
  const io = makeIo();
  setupSignaling(io, {
    now: () => now, makeLeaseId: () => initial.leaseId,
    logger: { log() {}, warn() {}, error() {}, info() {} },
    scheduler: {
      setTimeout() { return {unref(){}}; }, clearTimeout(){},
      setInterval(fn) { tick = fn; return {unref(){}}; },
    },
  });
  const host = new FakeSocket('fixture-host','host');
  const viewer = new FakeSocket(s.id,'viewer');
  host.handshake.auth.inputProtocolVersion = 2;
  viewer.handshake.auth.inputProtocolVersion = 2;
  io.connect(host); io.connect(viewer);
  const serverEmit = viewer.emit.bind(viewer);
  viewer.emit = (event,data,cb) => {
    const ret = serverEmit(event,data,cb);
    if (handlers[event]) handlers[event](data);
    return ret;
  };
  const clientEmit = s.emit.bind(s);
  s.emit = (event,data) => {
    const ret = clientEmit(event,data);
    viewer.trigger(event,data);
    return ret;
  };
  w.controlState = {state:'FREE', controller:false, hostOnline:true, lease:null};
  const latest = () => host.sent.filter(x => x.event === 'control-transition').at(-1).data;
  const apply = () => host.trigger('control-transition-ack', {leaseEpoch:latest().leaseEpoch, status:'applied'});
  w.requestControl({allowTakeover:false});
  apply();
  assert.equal(w.hasActiveControl(),true);
  assert.equal(!!w._currentControlAcquireIntent(),false);
  assert.equal(h.Input.getEffectiveInputGate().allowed,true);
  h.sent.length = 0;
  h.revoke = () => {
    now = 12000;
    tick();
    assert.equal(latest().reason,'lease-expired');
    assert.equal(w.controlState.state,'REVOKING');
  };
  h.free = apply;
  h.host = () => handlers['host-status']({online:true});
  h.welcome = () => handlers.connected({hostOnline:true});
  h.disconnect = () => {
    s.connected = false;
    handlers.disconnect('transport close');
  };
  return h;
}
// Simulate an ACK on the live data channel on either side of a signaling loss.
// An applied ACK from a suspended lease must never unlock the new input gate.
function pointerDuringLoss(mode) {
  const h = stable(mode);
  const w = h.WebRTC;
  function reply(packet) {
    w.acceptObservedInputAck({
      schemaVersion: 2, type: 'input_ack', inputType: 'mouse', status: 'applied',
      inputIds: packet.inputIds, leaseEpoch: packet.leaseEpoch, appliedSeq: packet.seq,
    }, { transport: 'datachannel', dataChannel: w.inputChannel });
    return h.trace.snapshot().events.filter(e => e.stage === 'ack').at(-1);
  }
  h.pointer('pointerdown');
  const down = h.writes().at(-1);
  assert.equal(down.action, 'down');
  h.advance(59);
  const before = reply(down);
  assert.equal(before.accepted, true);
  h.disconnect();
  const reset = h.writes().at(-1);
  assert.equal(reset.action, 'reset');
  assert.equal(reset.type, 'mouse');
  h.advance(48);
  const after = reply(reset);
  assert.equal(after.status, 'applied');
  assert.equal(after.accepted, false);
  h.advance(4000);
  const gate = h.Input.getEffectiveInputGate();
  assert.equal(gate.allowed, false);
  assert.ok(gate.blockedReasons.includes('desktop-write-reacquire-required'));
  report('pointer-during-loss', JSON.stringify({
    downAccepted: before.accepted, resetStatus: after.status, resetAccepted: after.accepted,
    ackFieldsPresent: ['receivingTransport', 'decision', 'cycleOwned'].filter(k => k in after),
    gate: gate.blockedReasons,
  }));
}
function check(h,label) {
  const w = h.WebRTC;
  report(label, JSON.stringify({
    connected:w.socket.connected, intent:!!w._currentControlAcquireIntent(),
    state:w.controlState.state, gate:h.Input.getEffectiveInputGate().blockedReasons,
    acquires:acquisitions(h).length, takeover:acquisitions(h).some(p=>p.payload.takeover),
    ui:message(h), button:h.elements.get('inputRecoveryControlBtn').textContent,
  }));
}
async function run(mode) {
  report(mode);
  pointerDuringLoss(mode);
  const cases = [
    ['600-frames-60s',0,h => { for(let i=0;i<600;i++){ h.freshFrame(); h.advance(100); } }],
    ['visibility+focus',0,h => {
      h.document.hidden = true; h.document.dispatch('visibilitychange');
      h.document.hidden = false; h.document.dispatch('visibilitychange');
      h.window.dispatch('focus');
    }],
    ['pageshow',0,h => h.suspendAndResume()],
    ['PC-only',0,h => h.WebRTC.createPeerConnection()],
    ['offer',1,h => h.WebRTC.createOffer()],
    ['refresh',1,h => h.WebRTC.refresh({reason:'reconnect:pc-failed'})],
    ['host-online',1,h => h.host()],
    ['host-online-during-revoke',1,()=>{}],
    ['duplicate-connected',1,h => h.welcome()],
    ['visibility-with-failed-DC',1,h => { h.setDataChannelOpen(false); h.document.dispatch('visibilitychange'); }],
    ['click',1,h => h.elements.get('inputRecoveryControlBtn').dispatch('click')],
  ];
  for (const [name,expected,action] of cases) {
    const h = stable(mode);
    if (name === '600-frames-60s') check(h,'active');
    h.revoke();
    if (name === '600-frames-60s') check(h,'expired');
    if (name === 'host-online-during-revoke') h.host();
    h.free();
    if (name === '600-frames-60s') check(h,'host-reset-confirmed');
    await action(h);
    check(h,name);
    assert.equal(acquisitions(h).length,expected,name);
    assert.ok(acquisitions(h).every(e => e.payload.takeover === false),name);
    assert.equal(h.WebRTC.controlState.state,expected ? 'GRANTING' : 'FREE', name);
    if (!expected) assert.ok(message(h).includes('输入上下文未确认'),name);
    if (name === 'click') {
      h.free();
      check(h,'grant-before-real-media');
      assert.equal(h.WebRTC.hasActiveControl(),true);
    }
  }
  report('Reproduced ' + cases.length + ' expiry cases and one disconnect. No live media or input tested.');
}
run('relay').then(() => run('direct')).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
