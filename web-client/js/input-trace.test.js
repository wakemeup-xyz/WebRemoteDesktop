const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const test = require('node:test');

let InputTrace = null;
try {
  ({ InputTrace } = require('./input-trace.js'));
} catch (_error) {
  // RED phase: the production collector is intentionally absent until the
  // first implementation step. The tests below must fail by assertion, not
  // by a module-loading error.
}

async function hashInputIds(ids) {
  const bytes = new TextEncoder().encode(ids.join('\x1f'));
  const digest = await webcrypto.subtle.digest('SHA-256', bytes);
  return Buffer.from(digest).toString('hex').slice(0, 16);
}

function requireCollector() {
  assert.equal(typeof InputTrace?.create, 'function', 'InputTrace.create must be available');
  return InputTrace;
}

async function settleHashes(trace, limit = 100) {
  for (let turn = 0; turn < limit && trace.snapshot().counters.pendingHashCount; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('correlates input IDs without retaining secret payload fields', async () => {
  const trace = requireCollector().create({ now: () => 10, hashInputIds });
  trace.record('dom-received', {
    inputType: 'keyboard', action: 'key', phase: 'down',
    focusKind: 'desktop', visibility: 'visible',
    key: 'KEY_CANARY', payload: { text: 'TEXT_CANARY' }, leaseId: 'LEASE_CANARY',
  });
  trace.record('transport-send', {
    inputType: 'keyboard', action: 'key', accepted: true,
    inputIds: ['kbd_fixture_1'], seq: 1, leaseEpoch: 7,
    key: 'KEY_CANARY', payload: { text: 'TEXT_CANARY' }, leaseId: 'LEASE_CANARY',
  });
  await settleHashes(trace);
  const snapshot = trace.snapshot();
  const transport = snapshot.events.find((event) => event.stage === 'transport-send');
  assert.equal(transport.inputIdHash, '3e9fd6a21afbb55b');
  const json = JSON.stringify(snapshot);
  for (const secret of ['kbd_fixture_1', 'KEY_CANARY', 'TEXT_CANARY', 'LEASE_CANARY']) {
    assert.equal(json.includes(secret), false, `snapshot leaked ${secret}`);
  }
});

test('preserves finite reset ACK reasons and rejects suffix/object/list canaries', () => {
  const trace = requireCollector().create({ now: () => 10 });
  const valid = [
    'signal-connect-error',
    'negotiation-timeout',
    'keyboard-reset-ack-unsupported-code',
    'mouse-reset-ack-invalid-input',
    'ack-unsupported-code',
    'keyboard-reset', 'blocked', 'revoked', 'ready',
  ];
  valid.forEach((reason) => trace.record('recovery', {
    inputType: 'control', action: 'recovery', state: 'failed', reason,
  }));
  trace.record('recovery', {
    inputType: 'control', action: 'recovery', state: 'failed',
    reason: 'keyboard-reset-ack-unsupported-code:CANARY',
  });
  trace.record('recovery', {
    inputType: 'control', action: 'recovery', state: 'failed',
    reason: { value: 'keyboard-reset-ack-unsupported-code' },
  });
  trace.record('recovery', {
    inputType: 'control', action: 'recovery', state: 'failed',
    reason: ['keyboard-reset-ack-unsupported-code'],
  });
  const reasons = trace.snapshot().events.map((event) => event.reason || null);
  assert.deepEqual(reasons.slice(0, valid.length), valid);
  assert.deepEqual(reasons.slice(valid.length), [null, null, null]);
});

test('retains bounded ACK source and decision metadata while dropping invalid values', () => {
  const trace = requireCollector().create({ now: () => 10 });
  trace.record('ack', {
    inputType: 'keyboard', action: 'reset', transport: 'socket', receivingTransport: 'datachannel',
    decision: 'mirror-not-authorized', cycleOwned: true, inputId: 'ACK_SOURCE_CANARY',
  });
  trace.record('ack', {
    inputType: 'keyboard', action: 'reset', receivingTransport: 'private-transport',
    decision: 'private-decision', cycleOwned: 'true',
  });
  const [valid, invalid] = trace.snapshot().events;
  assert.equal(valid.receivingTransport, 'datachannel');
  assert.equal(valid.decision, 'mirror-not-authorized');
  assert.equal(valid.cycleOwned, true);
  assert.equal(Object.hasOwn(invalid, 'receivingTransport'), false);
  assert.equal(Object.hasOwn(invalid, 'decision'), false);
  assert.equal(Object.hasOwn(invalid, 'cycleOwned'), false);
  assert.doesNotMatch(JSON.stringify(trace.snapshot()), /ACK_SOURCE_CANARY/);
});

test('records hash unavailability and failed digests without blocking input tracing', async () => {
  const unavailable = requireCollector().create({
    now: () => 10,
    hashInputIds: null,
  });
  unavailable.record('transport-send', {
    inputType: 'keyboard', action: 'key', accepted: true,
    inputIds: ['missing-crypto'], seq: 1,
  });
  await settleHashes(unavailable);
  assert.equal(unavailable.snapshot().events[0].inputIdHash, null);
  assert.equal(unavailable.snapshot().counters.hashUnavailable, 1);

  const failed = requireCollector().create({
    now: () => 10,
    hashInputIds: async () => { throw new Error('digest failed'); },
  });
  assert.doesNotThrow(() => failed.record('transport-send', {
    inputType: 'keyboard', action: 'key', accepted: true,
    inputIds: ['digest-failure'], seq: 1,
  }));
  await settleHashes(failed);
  assert.equal(failed.snapshot().events[0].inputIdHash, null);
  assert.equal(failed.snapshot().counters.hashUnavailable, 1);
});

test('bounds asynchronous hash work at 64 and reports dropped hash jobs', async () => {
  const resolvers = [];
  const trace = requireCollector().create({
    now: () => 10,
    hashInputIds: () => new Promise((resolve) => resolvers.push(resolve)),
  });
  for (let index = 0; index < 65; index += 1) {
    trace.record('transport-send', {
      inputType: 'keyboard', action: 'key', accepted: true,
      inputIds: [`bounded-${index}`], seq: index + 1,
    });
  }
  let snapshot = trace.snapshot();
  assert.equal(snapshot.counters.pendingHashCount, 64);
  assert.equal(snapshot.counters.droppedHashCount, 1);
  resolvers.splice(0).forEach((resolve) => resolve('abcdef0123456789'));
  await settleHashes(trace);
  snapshot = trace.snapshot();
  assert.equal(snapshot.counters.pendingHashCount, 0);
  assert.equal(snapshot.counters.hashUnavailable, 0);
});

test('ring eviction does not release unresolved hash slots', async () => {
  const resolvers = [];
  let hashCalls = 0;
  const trace = requireCollector().create({
    now: () => 10,
    hashInputIds: (ids) => {
      hashCalls += 1;
      return new Promise((resolve) => resolvers.push({ ids, resolve }));
    },
    setTimeoutFn: () => null,
  });

  for (let index = 0; index < 64; index += 1) {
    trace.record('transport-send', {
      inputType: 'keyboard', action: 'key', accepted: true, reliable: false,
      inputIds: [`stalled-${index}`], seq: index,
    });
  }
  assert.equal(hashCalls, 64);
  assert.equal(trace.snapshot().counters.pendingHashCount, 64);

  // Evict every original event while all digest promises remain unresolved.
  for (let index = 0; index < 256; index += 1) {
    trace.record('lifecycle', {
      action: 'visibility', state: 'visible', reason: 'visibility-visible',
    });
  }
  assert.equal(trace.snapshot().counters.pendingHashCount, 64);

  for (let index = 0; index < 64; index += 1) {
    trace.record('transport-send', {
      inputType: 'keyboard', action: 'key', accepted: true, reliable: false,
      inputIds: [`blocked-${index}`], seq: index,
    });
  }
  assert.equal(hashCalls, 64, 'evicted events must not free unresolved hash capacity');
  assert.equal(trace.snapshot().counters.droppedHashCount, 64);

  resolvers.splice(0).forEach(({ resolve }) => resolve('abcdef0123456789'));
  await settleHashes(trace);
  assert.equal(trace.snapshot().counters.pendingHashCount, 0);

  trace.record('transport-send', {
    inputType: 'keyboard', action: 'key', accepted: true, reliable: false,
    inputIds: ['after-stall'], seq: 99,
  });
  assert.equal(hashCalls, 65);
});

test('keeps the trace ring at 256 entries and the serialized snapshot under 64 KiB', () => {
  const trace = requireCollector().create({ now: () => 1000 });
  for (let index = 0; index < 300; index += 1) {
    trace.record('lifecycle', {
      action: index % 2 ? 'visibility' : 'focus',
      state: index % 2 ? 'hidden' : 'visible',
      reason: index % 2 ? 'visibility-hidden' : 'window-focus',
      connectionAttemptId: `attempt-${index}`,
      leaseEpoch: index,
    });
  }
  const snapshot = trace.snapshot();
  assert.equal(snapshot.events.length, 256);
  assert.ok(snapshot.counters.droppedEvents >= 44);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= 64 * 1024);
});

test('confirmed revocation only retires reset waiters in the exact request or lease scope', async () => {
  let now = 1000, tick;
  const incidents = [];
  const trace = requireCollector().create({ now: () => now, hashInputIds,
    setTimeoutFn(fn) { tick = fn; return 1; }, clearTimeoutFn() { tick = null; },
    onIncident: reason => incidents.push(reason) });
  const scope = { leaseEpoch: 4, connectionAttemptId: 'attempt-a' };
  const send = (inputId, fields = {}) => trace.record('transport-send', {
    ...scope, seq: 2, inputType: 'keyboard', action: 'reset', accepted: true, inputIds: [inputId], ...fields,
  });
  send('RESET_CANARY');
  send('MOUSE_CANARY', { inputType: 'pointer' });
  send('NEXT_CANARY', { leaseEpoch: 5 });
  send('OTHER_CANARY', { connectionAttemptId: 'attempt-b' });
  send('KEY_CANARY', { action: 'key' });
  const rejected = { ...scope, seq: 2, inputType: 'keyboard', inputId: 'RESET_CANARY', reason: 'unauthorized' };
  for (const invalid of [{ inputId: 'KEY_CANARY' }, { seq: 3 }, { inputType: 'mouse' },
    { leaseEpoch: 5 }, { connectionAttemptId: 'attempt-b' }, { reason: 'CANARY' }]) {
    assert.equal(trace.cancelInputReset({ ...rejected, ...invalid }), 0);
  }
  assert.equal(trace.cancelInputReset(rejected), 1);
  assert.equal(trace.cancelInputReset(rejected), 0);
  assert.equal(trace.cancelLeaseResets({ leaseEpoch: 4, reason: 'lease-expired' }), 0);
  assert.equal(trace.cancelLeaseResets({ ...scope, reason: 'lease-expired' }), 1);
  assert.equal(trace.snapshot().counters.pendingAckCount, 3);
  now += 3100;
  tick();
  await settleHashes(trace);
  const snapshot = trace.snapshot();
  assert.equal(snapshot.counters.ackTimeoutCount, 3);
  assert.deepEqual(incidents, ['input-ack-timeout']);
  assert.deepEqual(snapshot.events.filter(e => e.stage === 'recovery').map(e => [e.status, e.reason]),
    [['rejected', 'unauthorized'], ['revoked', 'lease-expired']]);
  assert.doesNotMatch(JSON.stringify(snapshot), /CANARY/);
  trace.dispose();
});

test('limits reliable ACK waiters and preserves late classification beside receiver outcome', () => {
  let now = 1000;
  let nextTimerId = 0;
  const timers = new Map();
  const incidents = [];
  const trace = requireCollector().create({
    now: () => now,
    hashInputIds: async () => null,
    setTimeoutFn(callback, delay) {
      const id = ++nextTimerId;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeoutFn(id) { timers.delete(id); },
    onIncident(reason, identity) { incidents.push({ reason, identity }); },
  });
  for (let index = 0; index < 260; index += 1) {
    trace.record('transport-send', {
      inputType: 'keyboard', action: 'key', accepted: true,
      inputIds: [`ack-${index}`], seq: index + 1, leaseEpoch: 7,
      connectionAttemptId: 'attempt-1',
    });
  }
  let snapshot = trace.snapshot();
  assert.equal(snapshot.counters.pendingAckCount, 256);
  assert.equal(snapshot.counters.evictedPendingAcks, 4);
  assert.ok(timers.size <= 1);

  now = 4001;
  const deadline = [...timers.values()][0];
  assert.ok(deadline, 'a single ACK deadline timer should be installed');
  deadline.callback();
  snapshot = trace.snapshot();
  assert.ok(snapshot.events.some((event) => event.stage === 'ack-timeout'));
  assert.equal(incidents.length, 256);
  assert.equal(incidents[0].reason, 'input-ack-timeout');
  assert.deepEqual(incidents[0].identity, {
    connectionAttemptId: 'attempt-1', leaseEpoch: 7,
  });

  now = 4100;
  trace.record('ack', {
    inputType: 'keyboard', inputIds: ['ack-259'], status: 'applied',
    appliedSeq: 260, leaseEpoch: 7, connectionAttemptId: 'attempt-1',
  });
  snapshot = trace.snapshot();
  const late = snapshot.events.find((event) => event.stage === 'ack' && event.reason === 'late-ack');
  assert.ok(late, 'a late ACK must remain distinguishable from an on-time success');
  assert.equal(late.accepted, true, 'late classification must not erase an applied receiver outcome');
  assert.equal(late.status, 'applied');
});

test('preserves receiver ACK outcome and does not clear on stale identity', () => {
  let now = 1000;
  let nextTimerId = 0;
  const timers = new Map();
  const incidents = [];
  const trace = requireCollector().create({
    now: () => now,
    hashInputIds: null,
    setTimeoutFn(callback, delay) {
      const id = ++nextTimerId;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeoutFn(id) { timers.delete(id); },
    onIncident(reason, identity) { incidents.push({ reason, identity }); },
  });
  trace.record('transport-send', {
    inputType: 'keyboard', action: 'key', accepted: true, inputIds: ['same-id'],
    seq: 1, leaseEpoch: 8, connectionAttemptId: 'attempt-current',
  });

  trace.record('ack', {
    inputType: 'keyboard', inputIds: ['same-id'], accepted: false, status: 'applied',
    appliedSeq: 1, leaseEpoch: 7, connectionAttemptId: 'attempt-old',
  });
  let snapshot = trace.snapshot();
  const staleAck = snapshot.events.find((event) => event.stage === 'ack');
  assert.equal(staleAck.accepted, false);
  assert.equal(staleAck.status, 'applied');
  assert.equal(staleAck.reason, undefined);
  assert.equal(snapshot.counters.pendingAckCount, 1);

  now = 4001;
  [...timers.values()][0].callback();
  snapshot = trace.snapshot();
  assert.equal(snapshot.counters.ackTimeoutCount, 1);
  assert.equal(incidents.length, 1);
  assert.ok(snapshot.events.some((event) => event.stage === 'ack-timeout'));

  now = 4100;
  trace.record('ack', {
    inputType: 'keyboard', inputIds: ['same-id'], accepted: false, status: 'applied',
    appliedSeq: 1, leaseEpoch: 8, connectionAttemptId: 'attempt-current',
  });
  snapshot = trace.snapshot();
  const lateAck = snapshot.events.filter((event) => event.stage === 'ack').at(-1);
  assert.equal(lateAck.accepted, false, 'late classification must not replace receiver acceptance');
  assert.equal(lateAck.status, 'applied');
  assert.equal(lateAck.reason, 'late-ack');
  assert.equal(snapshot.counters.pendingAckCount, 0);
});

test('aggregates high-frequency move and wheel input without per-event traces or hashing', () => {
  let hashCalls = 0;
  const trace = requireCollector().create({
    hashInputIds: async () => { hashCalls += 1; return 'never-used'; },
  });
  for (let index = 0; index < 1000; index += 1) {
    trace.record('dom-received', {
      inputType: 'pointer', action: 'move', phase: 'move', focusKind: 'desktop',
      inputIds: [`move-${index}`],
    });
    trace.record('transport-send', {
      inputType: 'mouse', action: index % 2 ? 'wheel' : 'move', accepted: true,
      inputIds: [`move-${index}`],
    });
  }
  const snapshot = trace.snapshot();
  assert.equal(snapshot.events.length, 0);
  assert.equal(hashCalls, 0);
  assert.equal(snapshot.counters.sampledEvents, 2000);
  assert.equal(snapshot.counters.mouseMoveCount, 1500);
  assert.equal(snapshot.counters.wheelCount, 500);
});

test('optional schema3 retains monotonic timestamps beyond ten minutes with matching traceNowMs', () => {
  let now = 700000.9;
  const trace = requireCollector().create({ schemaVersion: 3, now: () => now, hashInputIds: null });
  trace.record('lifecycle', { inputType: 'control', action: 'pause', text: 'TRACE_CLOCK_CANARY' });
  now = 1300123.8; trace.record('lifecycle', { inputType: 'control', action: 'resume' });
  const snapshot = trace.snapshot();
  assert.equal(snapshot.schemaVersion, 3); assert.deepEqual(snapshot.events.map(event => event.at), [700000, 1300123]);
  assert.equal(snapshot.traceNowMs, 1300123); assert.equal(snapshot.traceNowMs - snapshot.events[0].at, 600123);
  assert.equal(JSON.stringify(snapshot).includes('TRACE_CLOCK_CANARY'), false);
  trace.dispose();
});
test('schema3 timestamp validation rejects coercion, negative, nonfinite and unsafe clocks', () => {
  for (const value of ['700000', -1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const trace = requireCollector().create({ schemaVersion: 3, now: () => value, hashInputIds: null });
    trace.record('lifecycle', { inputType: 'control', action: 'pause' });
    const snapshot = trace.snapshot(); assert.equal(snapshot.traceNowMs, null); assert.equal(snapshot.events[0].at, null); trace.dispose();
  }
});


test('schema3 15-minute chronology and boot hashes prevent cross-boot age comparison', () => {
  let now=0;
  const first=requireCollector().create({schemaVersion:3,now:()=>now,hashInputIds:null});
  for(const value of [0,599999,600001,900000]){now=value;first.record('lifecycle',{action:'pause'});}
  const a=first.snapshot(); assert.deepEqual(a.events.map(e=>e.at),[0,599999,600001,900000]);
  assert.equal(a.traceNowMs,900000); assert.match(a.bootIdHash,/^[a-f0-9]{32}$/);
  assert.equal(first.snapshot().bootIdHash,a.bootIdHash);
  // A new collector represents a new trace epoch; only its own events use its clock.
  const second=requireCollector().create({schemaVersion:3,now:()=>0,hashInputIds:null});
  const b=second.snapshot();assert.notEqual(a.bootIdHash,b.bootIdHash);
  assert.equal(b.traceNowMs,0);assert.deepEqual(b.events,[]);
  first.dispose();second.dispose();
});


test('unordered ACK observations cannot evict reset timeout and retain ambiguous outcomes', () => {
  let now = 1;
  const trace = requireCollector().create({ now: () => now, hashInputIds: null });
  trace.record('ack-timeout', { inputType: 'mouse', action: 'reset', status: 'timeout', reliable: true });
  for (let i = 0; i < 1000; i++) {
    now++;
    trace.record('ack', { inputType: 'pointer', action: 'move', status: 'applied', accepted: false,
      reliable: false, matchedReliablePending: false });
  }
  for (const extra of [{ status: 'duplicate' }, { status: 'execution-failed' }, { status: 'late' },
    { reliable: true }, { matchedReliablePending: true }, { reliable: undefined }, { action: 'reset' }, { late: true }, { inputType: 'keyboard' }]) {
    trace.record('ack', { inputType: 'pointer', action: 'move', status: 'applied', accepted: false,
      reliable: false, matchedReliablePending: false, ...extra });
  }
  const result = trace.snapshot();
  assert.equal(result.events.filter(e => e.stage === 'ack-timeout').length, 1);
  assert.equal(result.counters.sampledAckEvents, 1000);
  assert.equal(result.events.filter(e => e.stage === 'ack').length, 9);
});

test('append and async digest measure only the changed event and never resurrect an evicted entry', async () => {
  const measured = [];
  let resolveHash;
  const trace = requireCollector().create({ now: () => 10,
    byteLength(value) { measured.push(JSON.parse(value)); return Buffer.byteLength(value); },
    hashInputIds: () => new Promise(resolve => { resolveHash = resolve; }) });
  trace.record('lifecycle', { action: 'pause' });
  assert.equal(measured.length, 1);
  trace.record('transport-send', { inputType: 'keyboard', action: 'key', reliable: false, inputIds: ['digest'] });
  assert.equal(measured.length, 2);
  resolveHash('abcdef0123456789');
  await Promise.resolve();
  assert.equal(measured.length, 3);
  assert.equal(measured[2].inputIdHash, 'abcdef0123456789');
  assert.ok(measured.every(event => event.stage && !event.events));
  trace.dispose();

  let resolveLate;
  const late = requireCollector().create({ now: () => 10,
    byteLength(value) { measured.push(JSON.parse(value)); return Buffer.byteLength(value); },
    hashInputIds: () => new Promise(resolve => { resolveLate = resolve; }) });
  late.record('gate', { action: 'key', inputIds: ['late-digest'] });
  for (let i = 0; i < 256; i++) late.record('lifecycle', { action: 'pause' });
  const before = measured.length;
  resolveLate('abcdef0123456789'); await Promise.resolve();
  assert.equal(measured.length, before);
  assert.equal(late.snapshot().events.some(event => event.inputIdHash), false);
  late.dispose();
});

test('final byte cap survives maximal entries, hash growth and malformed UTF8 input', async () => {
  const trace = requireCollector().create({ schemaVersion: 3, now: () => Number.MAX_SAFE_INTEGER,
    hashInputIds: async () => 'abcdef0123456789', setTimeoutFn: () => null });
  for (let i = 0; i < 400; i++) trace.record('transport-send', {
    inputType: 'keyboard', action: 'reset', phase: 'down', transport: 'datachannel', accepted: true,
    status: 'applied', reason: 'keyboard-reset-ack-unsupported-code', inputIds: [`cap-${i}`],
    connectionAttemptId: 'a'.repeat(96), leaseEpoch: 0x7fffffff, seq: i,
    focusKind: 'desktop', visibility: 'visible', state: 'reacquire-required', source: 'lifecycle',
    generation: 0x7fffffff, gateAllowed: true, surfaceState: 'uncertain', recoveryState: 'waiting',
    desktopWriteRecoveryState: 'reacquire-required', pendingMouseReset: true,
    text: '\ud800😀中文', reasonCanary: '\udfff',
  });
  await settleHashes(trace);
  const result = trace.snapshot();
  assert.ok(result.events.length <= 256);
  assert.ok(result.counters.pendingAckCount <= 256);
  assert.ok(result.counters.pendingHashCount <= 64);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 65536);
  assert.ok(result.counters.droppedEvents > 0);
  assert.equal(JSON.stringify(result).includes('中文'), false);
  trace.dispose();
});


test('snapshot final cap independently checks bytes and accounts every removed event', () => {
  const trace = requireCollector().create({ now: () => 1, byteLength: () => 0 });
  for (let i = 0; i < 256; i++) trace.record('ack', {
    inputType: 'keyboard', action: 'reset', status: 'execution-failed', accepted: false,
    phase: 'down', transport: 'datachannel', connectionAttemptId: 'a'.repeat(96),
    reason: 'keyboard-reset-ack-unsupported-code', seq: i, appliedSeq: i, leaseEpoch: i,
    focusKind: 'desktop', visibility: 'visible', state: 'reacquire-required', source: 'lifecycle',
    generation: i, gateAllowed: false, surfaceState: 'uncertain', recoveryState: 'waiting',
    desktopWriteRecoveryState: 'reacquire-required', pendingMouseReset: true,
  });
  const snapshot = trace.snapshot();
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 65536);
  assert.equal(snapshot.counters.droppedEvents, 256 - snapshot.events.length);
  assert.ok(snapshot.counters.droppedEvents > 0);
  trace.dispose();
});

test('sampling cannot delete existing reliable waiters even with conflicting unordered hints', () => {
  let now = 1; let deadline;
  const trace = requireCollector().create({ now: () => now, hashInputIds: null,
    setTimeoutFn: callback => { deadline = callback; return 1; }, clearTimeoutFn() {} });
  trace.record('transport-send', { inputType: 'pointer', action: 'reset', accepted: true,
    reliable: true, inputIds: ['reset-pending'], leaseEpoch: 4, connectionAttemptId: 'current' });
  trace.record('ack', { inputType: 'pointer', action: 'move', status: 'applied', accepted: false,
    reliable: false, matchedReliablePending: false, inputIds: ['reset-pending'], leaseEpoch: 3,
    connectionAttemptId: 'old' });
  assert.equal(trace.snapshot().counters.pendingAckCount, 1);
  now = 4000; deadline();
  trace.record('ack', { inputType: 'pointer', action: 'move', status: 'applied', accepted: false,
    reliable: false, matchedReliablePending: false, inputIds: ['reset-pending'], leaseEpoch: 4,
    connectionAttemptId: 'current' });
  const snapshot = trace.snapshot();
  assert.equal(snapshot.counters.pendingAckCount, 0);
  assert.equal(snapshot.counters.sampledAckEvents, 1);
  assert.equal(snapshot.events.at(-1).reason, 'late-ack');
  trace.dispose();
});
