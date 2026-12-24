// The finish of the member window, the send button and the guide's buttons: the shared opening, scrim, shadow ring, tag, corners and times.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const member = readCss('src/features/agents/member-window.css'), styles = readCss('src/shared/styles/styles.css');
const source = file => fs.readFileSync(path.join(__dirname, '../src/features', file), 'utf8');

test('the member window opens, dims and casts its shadow as the other windows do', () => {
  assertRule(member, '.member-window-overlay', { background: 'var(--scrim)', animation: 'settings-fade-in var(--motion-dialog) var(--ease-out)' });
  assertRule(member, '.member-window', { animation: 'settings-dialog-in var(--motion-dialog) var(--ease-out-expo)' });
  assert.deepEqual(member.declarations.filter(({ property }) => /shadow/.test(property)), [], 'it draws no shadow of its own');
  const ring = styles.blocks.filter(({ selector }) => selector.startsWith(':is(') && selector.includes('.member-window'));
  assert.deepEqual(ring.map(({ properties }) => properties['anchor-name'] ?? properties['box-shadow']), ['--raised', 'var(--shadow-pop)', 'var(--shadow-dialog)']);
});

test('the member window’s rows have the control corner, the shared times and a press of their own; its centred button stays put when pressed', () => {
  for (const row of ['.member-window-task', '.member-window-step', '.member-window-detail']) assertRule(member, row, { 'border-radius': 'var(--radius-control)' });
  assert.deepEqual(member.declarations.filter(({ value }) => /(?<![\d.])(\.12s|120ms)/.test(value)), []);
  for (const pressed of ['.member-window-task:active:not([aria-selected="true"])', 'button.member-window-step:active']) {
    assertRule(member, pressed, { background: 'var(--bg-selected)', 'transition-duration': 'var(--press-ms)' });
  }
  // A pressed .button sets transform (styles.css), which would undo a transform that centres it.
  const jump = member.rule('.member-window-jump');
  assert.deepEqual([jump.transform, jump.translate], [undefined, '-50%']);
});

test('the send button’s icon is 16 in both message boxes', () => {
  for (const file of ['terminal/LeadStart.tsx', 'native-session/NativeSessionView.tsx']) assert.deepEqual(source(file).match(/<PaperPlaneRight size=\{\d+\}/g), ['<PaperPlaneRight size={16}'], file);
});

test('the guide’s two buttons take the size and weight of every button', () => {
  const rule = readCss('src/features/guide/guide.css').rule('.guide-footer .button');
  assert.deepEqual([rule['font-size'], rule['font-weight']], [undefined, undefined]);
});
