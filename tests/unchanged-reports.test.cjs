// What a ResizeObserver or an IntersectionObserver reports again and again is told to React only when it differs: React keeps every value told
// until the component is drawn again, and a message or a card that never changes is not drawn again however often its project is shown.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, icons = new Proxy({}, { get: () => noop });
const stands = Object.fromEntries(['Timeline', 'pasted-pictures', 'message-quote', 'Markdown', 'file-popup', 'i18n', 'time', 'UserAvatar', 'room-mentions.ts', 'quoted-speaker.ts']
  .map(name => [`./${name}`, { t: text => text }]));

// told: every value set, in order; the state itself keeps its first one. report(entry): what each observer hears.
function observed(t, file, stands, name, ...args) {
  const told = [], heard = [], none = { getContext: () => ({ measureText: text => ({ width: text.length }) }) };
  class Observer { constructor(run) { this.run = run; } observe() { heard.push(this.run); } unobserve() {} disconnect() {} }
  stubGlobals(t, { ResizeObserver: Observer, IntersectionObserver: Observer, MutationObserver: class { observe() {} disconnect() {} },
    document: { createElement: () => none }, getComputedStyle: () => ({ paddingLeft: '0', paddingRight: '0', columnGap: '0', font: '14px x', position: '', display: '' }),
    window: { agentrix: {} } }, () => view.dispose());
  const view = hookHarness(file, { '@phosphor-icons/react': icons, ...stands }, { useState: initial => [initial, value => told.push(value)],
    useRef: () => ({ current: args[0]?.node ?? null }) });
  view.render(name, ...args);
  return { told, report: entry => heard.forEach(run => run([entry])) };
}

test('a message shown again and again tells once that it is short, and once more when it grows long', t => {
  const node = { scrollHeight: 40, clientHeight: 40 };
  const { told, report } = observed(t, 'src/features/reading/PendingPromptEntries.tsx', stands, 'UserText', { node, text: 'words' });
  for (let round = 0; round < 3; round++) report();
  assert.deepEqual(told, [false]);
  node.scrollHeight = 90;
  report(); report();
  assert.deepEqual(told, [false, true]);
});

test('the hint of a message box is told when another one fits, not at each new size', t => {
  const node = { value: '', clientWidth: 100, clientHeight: 20, parentElement: null }, hints = ['x'.repeat(80), 'short'];
  const { told, report } = observed(t, 'src/shared/useFittingHint.ts', {}, 'useFittingHint', { current: node }, hints);
  for (const width of [100, 110, 120, 30, 40]) { node.clientWidth = width; report(); }
  assert.deepEqual(told, [0, 1]);
});
