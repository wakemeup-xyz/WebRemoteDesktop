const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { MediaActivityController } = require('./media-activity-controller.js');

test('exposes the controller object directly on the browser global', () => {
  const browserGlobal = {};
  const source = fs.readFileSync(path.join(__dirname, 'media-activity-controller.js'), 'utf8');

  vm.runInNewContext(source, { window: browserGlobal, globalThis: browserGlobal });

  assert.equal(typeof browserGlobal.MediaActivityController.create, 'function');
});

test('starts active with generation zero and no suspension reasons', () => {
  const controller = MediaActivityController.create();

  assert.deepEqual(controller.snapshot(), {
    state: 'active',
    reasons: [],
    generation: 0,
  });
});

test('suspends media for recognized reasons in deterministic order', () => {
  const controller = MediaActivityController.create();

  controller.setReason('page-hide', true);
  controller.setReason('manual-pause', true);
  controller.setReason('terminal-active', true);
  controller.setReason('user-idle', true);
  controller.setReason('page-hidden', true);

  assert.equal(controller.hasReason('terminal-active'), true);
  assert.deepEqual(controller.snapshot(), {
    state: 'suspended',
    reasons: ['manual-pause', 'terminal-active', 'user-idle', 'page-hidden', 'page-hide'],
    generation: 5,
  });
});

test('increments generation and calls onChange only for state changes', () => {
  const changes = [];
  const controller = MediaActivityController.create({
    onChange(snapshot) {
      changes.push(snapshot);
    },
  });

  controller.setReason('manual-pause', true);
  controller.setReason('manual-pause', true);
  controller.setReason('manual-pause', false);
  controller.setReason('manual-pause', false);

  assert.equal(controller.snapshot().generation, 2);
  assert.deepEqual(changes, [
    {
      state: 'suspended',
      reasons: ['manual-pause'],
      generation: 1,
    },
    {
      state: 'active',
      reasons: [],
      generation: 2,
    },
  ]);
});

test('returns the current snapshot for changed and repeated reason writes', () => {
  const controller = MediaActivityController.create();

  assert.deepEqual(controller.setReason('manual-pause', true), {
    state: 'suspended',
    reasons: ['manual-pause'],
    generation: 1,
  });
  assert.deepEqual(controller.setReason('manual-pause', true), {
    state: 'suspended',
    reasons: ['manual-pause'],
    generation: 1,
  });
});

test('clearing terminal activity leaves a manual pause suspended', () => {
  const controller = MediaActivityController.create();
  controller.setReason('manual-pause', true);
  controller.setReason('terminal-active', true);

  assert.deepEqual(controller.setReason('terminal-active', false), {
    state: 'suspended',
    reasons: ['manual-pause'],
    generation: 3,
  });
  assert.deepEqual(controller.snapshot(), {
    state: 'suspended',
    reasons: ['manual-pause'],
    generation: 3,
  });
});

test('rejects unknown reasons without mutating an already-suspended controller', () => {
  const controller = MediaActivityController.create();
  controller.setReason('page-hidden', true);
  const before = controller.snapshot();

  assert.throws(() => controller.setReason('network-lost', true), /Unknown media suspension reason: network-lost/);
  assert.throws(() => controller.hasReason('network-lost'), /Unknown media suspension reason: network-lost/);
  assert.deepEqual(controller.snapshot(), before);
});
