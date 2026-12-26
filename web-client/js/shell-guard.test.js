'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function createShellFixture(options = {}) {
  const elements = {
    loadingText: { textContent: '' },
    retryButton: { hidden: true },
    coreControl: { disabled: false },
  };
  let deadline = null;
  let clock = Number(options.nowMs || 12.5);
  const context = {
    window: null,
    document: {
      readyState: 'complete',
      addEventListener() {},
      getElementById(id) {
        if (id === 'loadingText') return elements.loadingText;
        if (id === 'coreRetryBtn') return elements.retryButton;
        return null;
      },
      querySelectorAll(selector) {
        return selector === '[data-core-control]' ? [elements.coreControl] : [];
      },
    },
    performance: {
      now() { return clock; },
    },
    setTimeout(callback, ms) {
      deadline = { callback, ms };
      return 1;
    },
    clearTimeout() { deadline = null; },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'shell-guard.js'), 'utf8'), context);
  return {
    shell: context.__WRD_SHELL__,
    elements,
    advance(ms) { clock += ms; },
    fireDeadline() { deadline?.callback?.(); },
    deadlineMs() { return deadline?.ms; },
  };
}

test('html-shell is marked immediately at shell parse with performance time', () => {
  const { shell } = createShellFixture({ nowMs: 42.25 });
  const snap = shell.snapshot();
  assert.equal(snap.marks[0].name, 'html-shell');
  assert.equal(snap.marks[0].atMs, 42.25);
});

test('start intent waits for both verification and core, and failure clears it', () => {
  const { shell, elements } = createShellFixture();
  let starts = 0;
  shell.setAuthCheck({ state: 'unavailable', reason: 'superseded' });
  shell.acknowledgeStartClick();
  shell.installCore(() => starts++);
  assert.equal(starts, 0);
  assert.match(elements.loadingText.textContent, /验证/);
  shell.setAuthCheck({ state: 'verified' });
  assert.equal(starts, 1);
  shell.setAuthCheck({ state: 'unavailable', reason: 'superseded' });
  shell.acknowledgeStartClick();
  shell.setAuthCheck({ state: 'unavailable', reason: 'network' });
  shell.setAuthCheck({ state: 'verified' });
  assert.equal(starts, 1);
});

test('core deadline is five seconds and leaves a visible retryable state', () => {
  const { elements, fireDeadline, deadlineMs } = createShellFixture();
  assert.equal(deadlineMs(), 5000);
  fireDeadline();
  assert.equal(elements.loadingText.textContent, '页面资源加载超时');
  assert.equal(elements.retryButton.hidden, false);
});

test('pre-core Start click is acknowledged and transferred exactly once', () => {
  const { shell, elements, advance } = createShellFixture({ nowMs: 10 });
  advance(5);
  shell.acknowledgeStartClick();
  assert.equal(elements.loadingText.textContent, '正在加载必要资源…');
  assert.equal(shell.snapshot().marks.at(-1).name, 'start-click');
  let calls = 0;
  shell.setAuthCheck({ state: 'verified' });
  advance(20);
  shell.installCore(() => { calls += 1; });
  shell.installCore(() => { calls += 100; });
  assert.equal(calls, 1);
  const names = shell.snapshot().marks.map((mark) => mark.name);
  assert.equal(names.join(','), 'html-shell,start-click,core-interactive');
  assert.equal(shell.snapshot().marks.at(-1).atMs, 35);
});

test('marked core controls are disabled before takeover and enabled after installCore', () => {
  const { shell, elements } = createShellFixture();
  assert.equal(elements.coreControl.disabled, true);
  shell.installCore(() => {});
  assert.equal(elements.coreControl.disabled, false);
});

test('DOMContentLoaded disable is skipped after deferred installCore wins the race', () => {
  const elements = {
    loadingText: { textContent: '' },
    retryButton: { hidden: true },
    coreControl: { disabled: false },
  };
  let domContentLoaded = null;
  let clock = 10;
  const context = {
    window: null,
    document: {
      readyState: 'loading',
      addEventListener(type, handler) {
        if (type === 'DOMContentLoaded') domContentLoaded = handler;
      },
      getElementById(id) {
        if (id === 'loadingText') return elements.loadingText;
        if (id === 'coreRetryBtn') return elements.retryButton;
        return null;
      },
      querySelectorAll(selector) {
        return selector === '[data-core-control]' ? [elements.coreControl] : [];
      },
    },
    performance: { now() { return clock; } },
    setTimeout() { return 1; },
    clearTimeout() {},
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'shell-guard.js'), 'utf8'), context);

  assert.equal(typeof domContentLoaded, 'function');
  // Deferred desktop-core installs before DOMContentLoaded (real browser order).
  clock = 48;
  context.__WRD_SHELL__.installCore(() => {});
  assert.equal(elements.coreControl.disabled, false);

  domContentLoaded();
  assert.equal(elements.coreControl.disabled, false);
  assert.equal(context.__WRD_SHELL__.snapshot().coreInstalled, true);
});

test('DOMContentLoaded still disables core controls when installCore has not run', () => {
  const elements = {
    loadingText: { textContent: '' },
    retryButton: { hidden: true },
    coreControl: { disabled: false },
  };
  let domContentLoaded = null;
  const context = {
    window: null,
    document: {
      readyState: 'loading',
      addEventListener(type, handler) {
        if (type === 'DOMContentLoaded') domContentLoaded = handler;
      },
      getElementById(id) {
        if (id === 'loadingText') return elements.loadingText;
        if (id === 'coreRetryBtn') return elements.retryButton;
        return null;
      },
      querySelectorAll(selector) {
        return selector === '[data-core-control]' ? [elements.coreControl] : [];
      },
    },
    performance: { now() { return 10; } },
    setTimeout() { return 1; },
    clearTimeout() {},
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'shell-guard.js'), 'utf8'), context);

  assert.equal(elements.coreControl.disabled, false);
  domContentLoaded();
  assert.equal(elements.coreControl.disabled, true);
  assert.equal(context.__WRD_SHELL__.snapshot().coreInstalled, false);
});


test('a failed verification discards a queued click and requires a fresh click', () => {
  const { shell } = createShellFixture();
  let calls = 0;
  shell.acknowledgeStartClick();
  shell.installCore(() => { calls++; });
  assert.equal(calls, 0);
  shell.setAuthCheck({ state: 'unavailable', reason: 'network' });
  assert.equal(shell.snapshot().queuedStart, false);
  shell.setAuthCheck({ state: 'verified' });
  assert.equal(calls, 0);
  shell.acknowledgeStartClick();
  assert.equal(calls, 1);
  shell.setAuthCheck({ state: 'unavailable' });
  shell.acknowledgeStartClick();
  assert.equal(calls, 1);
});

test('late core install closes stale failure UI once and retains the deadline failure mark', () => {
  const { shell, elements, fireDeadline } = createShellFixture();
  let starts = 0;
  shell.setAuthCheck({ state: 'verified' });
  shell.acknowledgeStartClick();
  fireDeadline();
  assert.equal(elements.retryButton.hidden, false);
  shell.installCore(() => starts++);
  shell.installCore(() => starts++);
  // Even a previously verified intent expires at the visible deadline.
  assert.equal(starts, 0);
  shell.acknowledgeStartClick();
  assert.equal(starts, 1);
  assert.equal(elements.retryButton.hidden, true);
  assert.ok(shell.snapshot().marks.some((entry) => entry.name === 'core-failed'));
  assert.notEqual(elements.loadingText.textContent, '页面资源加载超时');
  shell.failCore('stale load error');
  assert.equal(elements.retryButton.hidden, true);
});

test('core load failure cancels queued start even if verified resources arrive later', () => {
  const { shell, fireDeadline, elements } = createShellFixture();
  let starts = 0;
  shell.acknowledgeStartClick();
  fireDeadline();
  assert.equal(shell.snapshot().queuedStart, false);
  assert.equal(elements.retryButton.hidden, false);
  shell.setAuthCheck({ state: 'verified' });
  shell.installCore(() => { starts += 1; });
  assert.equal(starts, 0);
  shell.acknowledgeStartClick();
  assert.equal(starts, 1);
});
