'use strict';

// In-memory Viewer/Host only. No listener, production diagnostics or desktop.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-reset-rejection-'));
process.env.WRD_DIAG_DIR = tmp;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
for (const key of ['JWT_SECRET', 'VIEWER_ACCESS_PASSWORD', 'HOST_SHARED_SECRET']) {
  process.env[key] = randomUUID();
}
const { createStructuredLogger } = require('../lib/observability/logger');
const { DesktopControlLease } = require('../lib/desktop-control-lease');
const { setupSignaling, createRuntimeContext } = require('./signaling');
const { FakeSocket, makeIo } = require('./signaling-test-fixture');

function fixture() {
  const context = createRuntimeContext();
  const io = makeIo(context);
  const events = [], timers = new Set();
  let clock = 0, tick;
  const now = () => clock;
  const lease = new DesktopControlLease({ now, makeLeaseId: () => 'lease-private-' + randomUUID() });
  setupSignaling(io, {
    runtimeContext: context, desktopControlLease: lease, now, controlHeartbeatNow: now,
    viewerFreshnessScheduler: { setInterval: () => ({ unref() {} }), clearInterval() {} },
    logger: {}, structuredLogger: createStructuredLogger({ write: value => events.push(JSON.parse(value)) }),
    scheduler: {
      setInterval(fn) { tick = fn; return { unref() {} }; },
      setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
      clearTimeout(timer) { timers.delete(timer); },
    },
  });
  const connect = (role, id) => {
    const socket = new FakeSocket(id, role);
    socket.handshake.auth.inputProtocolVersion = 2;
    io.connect(socket);
    return socket;
  };
  const host = connect('host', 'host-private');
  const viewer = connect('viewer', 'viewer-private');
  function apply() {
    const { leaseEpoch } = host.sent.filter(r => r.event === 'control-transition').at(-1).data;
    host.trigger('control-transition-ack', { leaseEpoch, status: 'applied' });
  }
  function grant() {
    viewer.trigger('control-acquire', { requestId: 'request' });
    apply();
    return lease.getActiveLease(viewer.id);
  }
  const active = grant();
  function bind(connectionAttemptId, connectionAttemptSequence) {
    viewer.trigger('connection-attempt-bind', {
      ...lease.getActiveLease(viewer.id), connectionAttemptId, connectionAttemptSequence,
    });
    assert.equal(viewer.sent.at(-1).event, 'connection-attempt-bound');
  }
  const reset = (type = 'keyboard') => ({
    schemaVersion: 2, ...active, type, action: 'reset', seq: 7,
    connectionAttemptId: 'attempt-private-1', inputIds: ['reset-private-1'],
    payload: { reason: 'transport-change' },
  });
  const heartbeat = (sequence, attempt = 1) => ({
    ...active, heartbeatAckVersion: 1, heartbeatScopeVersion: 1, heartbeatScopeId: 'a'.repeat(32),
    connectionAttemptId: 'attempt-private-' + attempt, connectionAttemptSequence: attempt,
    heartbeatSeq: sequence,
  });
  return {
    lease, active, viewer, host, events, timers, apply, grant, bind, reset, heartbeat,
    tick: () => tick(), advance: ms => { clock += ms; },
    fire(timer) { timers.delete(timer); clock += timer.ms; timer.fn(); },
  };
}

const emitted = (socket, name) => socket.sent.filter(r => r.event === name).map(r => r.data);
const rejected = socket => emitted(socket, 'input-reset-rejected');
const summaries = h => h.events.filter(e => e.event === 'control_heartbeat_observed');
const retries = h => h.events.filter(e => e.event === 'control_grant_retry');

test('a delayed scoped release never revokes the successor on the same socket', () => {
  const h = fixture();
  h.viewer.trigger('control-release', { ...h.active, reason: 'input-recovery-timeout' });
  assert.equal(h.lease.snapshot().state, 'REVOKING');
  h.apply();
  const current = h.grant();
  for (const data of [h.active, { leaseEpoch: current.leaseEpoch }, { leaseId: current.leaseId },
    { leaseEpoch: current.leaseEpoch, leaseId: h.active.leaseId }]) {
    h.viewer.trigger('control-release', data);
    assert.equal(h.lease.getActiveLease(h.viewer.id)?.leaseEpoch, current.leaseEpoch);
  }
  h.viewer.trigger('control-release', { reason: 'released' });
  assert.equal(h.lease.snapshot().state, 'REVOKING', 'legacy release remains compatible');
});

for (const type of ['keyboard', 'mouse']) {
  for (const reason of ['unauthorized', 'wrong-attempt']) {
    test(type + ' reset rejection is a separate, sender-only result after ' + reason, () => {
      const h = fixture();
      h.bind('attempt-private-1', 1);
      const old = h.reset(type);
      if (reason === 'unauthorized') {
        h.advance(12001);
        h.tick();
        h.apply();
        h.grant();
      }
      h.bind('attempt-private-2', 2);
      const current = h.lease.getActiveLease(h.viewer.id);
      const expected = {
        schemaVersion: 1, status: 'rejected', reason, inputType: type, leaseEpoch: old.leaseEpoch,
        seq: old.seq, connectionAttemptId: old.connectionAttemptId, inputIds: [old.inputIds[0]],
      };
      for (let attempt = 1; attempt <= 2; attempt++) {
        h.viewer.trigger('input', old);
        assert.deepEqual(rejected(h.viewer), Array(attempt).fill(expected));
        assert.deepEqual(h.lease.getActiveLease(h.viewer.id), current);
      }
      assert.deepEqual(emitted(h.host, 'input'), []);
      assert.deepEqual(rejected(h.host), []);
      assert.deepEqual(emitted(h.viewer, 'input-ack'), []);
      assert.equal(h.events.filter(e => e.event === 'signal_input_rejected').length, 2);
      assert.doesNotMatch(JSON.stringify(h.events), /attempt-private|lease-private|reset-private|viewer-private/);
      h.viewer.trigger('input', {
        ...old, ...current, connectionAttemptId: 'attempt-private-2', inputIds: ['new-input'],
      });
      assert.equal(emitted(h.host, 'input').length, 1);
      assert.equal(rejected(h.viewer).length, 2);
    });
  }
}

test('unrelated, ambiguous and malformed requests never receive a reset denial envelope', () => {
  const h = fixture();
  h.bind('attempt-private-2', 2);
  const wrongLease = { ...h.reset(), leaseId: 'retired-lease-0001' };
  for (const change of [
    { inputIds: [] }, { inputIds: ['a', 'b'] }, { inputIds: Array(1) },
    { inputIds: ['a'.repeat(129)] }, { inputIds: ['not valid'] }, { connectionAttemptId: undefined },
    { connectionAttemptId: 'a'.repeat(129) }, { leaseId: 'z'.repeat(129) }, { seq: 0 },
    { leaseEpoch: -1 }, { seq: Number.MAX_SAFE_INTEGER + 1 }, { payload: { reason: 'invalid' } },
    { action: 'text', payload: { text: 'private-text' } },
    { type: 'command', action: 'showDock', payload: {} }, { extra: 'private-extra' },
  ]) h.viewer.trigger('input', { ...wrongLease, ...change });
  h.host.trigger('input', wrongLease);
  assert.deepEqual(rejected(h.host), []);
  assert.deepEqual(rejected(h.viewer), []);
  assert.deepEqual(emitted(h.host, 'input'), []);
  assert.doesNotMatch(JSON.stringify(h.events), /private-text|private-extra/);
});

test('late reset from a disconnected socket cannot trigger a reply, reset transition or forward', () => {
  const h = fixture();
  h.viewer.disconnect();
  const hostCount = h.host.sent.length;
  const viewerCount = h.viewer.sent.length;
  h.advance(20000);
  h.viewer.trigger('input', h.reset());
  assert.equal(h.viewer.sent.length, viewerCount);
  assert.equal(h.host.sent.length, hostCount);
});

test('expired reset itself advances expiry, waits for Host, and never becomes an input ACK', () => {
  const h = fixture();
  h.bind('attempt-private-1', 1);
  h.advance(12000);
  h.viewer.trigger('input', h.reset());
  h.viewer.trigger('input', h.reset());
  assert.equal(h.lease.snapshot().state, 'REVOKING');
  assert.deepEqual(emitted(h.host, 'input'), []);
  assert.equal(emitted(h.host, 'control-transition').filter(p => p.reason === 'lease-expired').length, 1);
  assert.deepEqual(rejected(h.viewer).map(p => p.reason), ['unauthorized', 'unauthorized']);
  assert.deepEqual(emitted(h.viewer, 'input-ack'), []);
  h.apply();
  assert.equal(h.lease.snapshot().state, 'FREE');
  assert.equal(summaries(h).filter(e => e.meta.reason === 'lease-expired').length, 1);
  assert.deepEqual(emitted(h.viewer, 'input-ack'), []);
});

test('retired scoped heartbeat cannot renew the lease or replace the current accepted sequence', () => {
  const h = fixture();
  h.bind('attempt-private-1', 1);
  h.bind('attempt-private-2', 2);
  const ack = [];
  const send = packet => h.viewer.listeners('control-heartbeat')[0](packet, reply => ack.push(reply));
  send(h.heartbeat(3, 2));
  h.advance(11200);
  send(h.heartbeat(99));
  send({ ...h.heartbeat(100), connectionAttemptSequence: 2 });
  assert.equal(ack.length, 1);
  assert.deepEqual(emitted(h.viewer, 'control-heartbeat-rejected').map(r => r.heartbeatSeq), [99, 100]);
  const first = summaries(h).find(r => r.meta.reason === 'rejected').meta;
  assert.equal(first.lastAcceptedHeartbeatSeq, 3);
  assert.equal(first.lastAckEnqueuedHeartbeatSeq, 3);
  assert.equal(first.scopeAttemptSequence, 2);
  assert.equal(first.lastAcceptedAgeMs, 11200);
  h.advance(800);
  h.tick();
  assert.equal(h.lease.snapshot().state, 'REVOKING');
});

test('legacy, first and in-flight newer attempts are not mistaken for retired attempts', () => {
  const h = fixture();
  h.advance(5000);
  h.viewer.trigger('control-heartbeat', h.heartbeat(1));
  h.bind('attempt-private-1', 1);
  h.advance(9000);
  h.viewer.trigger('control-heartbeat', h.heartbeat(1, 2));
  h.bind('attempt-private-2', 2);
  h.advance(9000);
  h.viewer.trigger('control-heartbeat', h.active);
  h.advance(9000);
  h.tick();
  assert.equal(h.lease.snapshot().state, 'ACTIVE');
  assert.deepEqual(emitted(h.viewer, 'control-heartbeat-rejected'), []);
});

test('one expiry summary and one first late-rejection summary per epoch despite a burst', () => {
  const h = fixture();
  h.bind('attempt-private-1', 1);
  for (let generation = 0; generation < 2; generation++) {
    const authority = h.lease.getActiveLease(h.viewer.id);
    const packet = { ...h.heartbeat(12), ...authority };
    h.viewer.trigger('control-heartbeat', packet);
    h.advance(12234);
    h.tick();
    h.apply();
    h.advance(310);
    for (let i = 13; i <= 100; i++) h.viewer.trigger('control-heartbeat', { ...packet, heartbeatSeq: i });
    const rows = summaries(h).filter(row => row.meta.leaseEpoch === authority.leaseEpoch);
    assert.deepEqual(rows.map(row => row.meta.reason), ['lease-expired', 'rejected']);
    const expired = rows[0].meta, late = rows[1].meta;
    assert.equal(expired.lastReceivedAgeMs, 12234);
    assert.equal(late.lastAcceptedHeartbeatSeq, 12);
    assert.equal(late.lastReceivedHeartbeatSeq, 13);
    assert.equal(late.lastReceivedLeaseEpoch, authority.leaseEpoch);
    assert.equal(late.lastReceiveGapMs, 12544);
    assert.equal(late.lastAcceptedAgeMs, 12544);
    assert.match(rows[1].correlation.socketHash, /^[a-f0-9]{32}$/);
    assert.doesNotMatch(JSON.stringify(rows), /private|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
    h.grant();
  }
});

test('last retry is observable, and a new silent lease does not inherit prior heartbeat ages', () => {
  const h = fixture();
  h.bind('attempt-private-1', 1);
  h.viewer.trigger('control-heartbeat', h.heartbeat(3));
  h.viewer.trigger('control-release', { reason: 'released' });
  h.apply();
  h.grant();
  for (let i = 0; i < 3; i++) h.fire([...h.timers][0]);
  assert.deepEqual(retries(h).map(row => [row.meta.attempt, row.meta.finalAttempt]),
    [[2, false], [3, false], [4, true]]);
  assert.equal(h.timers.size, 0);
  h.advance(3600);
  h.tick();
  const expiry = summaries(h).at(-1).meta;
  assert.equal(expiry.reason, 'lease-expired');
  assert.equal(expiry.lastAcceptedHeartbeatSeq, null);
  assert.equal(expiry.lastAcceptedAgeMs, null);
  assert.equal(expiry.lastGrantAgeMs, 3600);
});

test('synchronous grant receipt on a retry logs only that retry and retires the timer', () => {
  const h = fixture();
  const send = h.viewer.emit.bind(h.viewer);
  h.viewer.emit = (name, packet, ack) => {
    if (name === 'control-grant') {
      h.viewer.trigger('control-grant-ack', { schemaVersion: 1, leaseEpoch: packet.leaseEpoch });
    }
    return send(name, packet, ack);
  };
  h.fire([...h.timers][0]);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(retries(h).map(row => row.meta.attempt), [2]);
  assert.equal(emitted(h.viewer, 'control-grant').length, 2);
});

test('a stale retry timer cannot cancel the successor grant or send a retired lease', () => {
  const h = fixture();
  const oldTimer = [...h.timers][0];
  h.viewer.trigger('control-release', { reason: 'released' });
  h.apply();
  const next = h.grant();
  const current = [...h.timers][0];
  oldTimer.fn();
  assert.equal(h.timers.has(current), true);
  h.fire(current);
  assert.equal(emitted(h.viewer, 'control-grant').at(-1).leaseEpoch, next.leaseEpoch);
  assert.equal(retries(h).length, 1);
  h.advance(12000);
  h.fire([...h.timers][0]);
  assert.equal(emitted(h.viewer, 'control-grant').length, 3);
});
