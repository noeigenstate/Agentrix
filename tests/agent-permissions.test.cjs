const { createPublicState } = require('../electron/app/public-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

test('terminals show in the order they were dragged into; a new one comes last and a stale order is refused', () => {
  const project = { id: 'p', terminals: [{ id: 'a' }, { id: 'b' }], terminalOrder: ['b', 'gone', 'p'] }, saved = [];
  const context = vm.createContext({ sessions: new Map([['p', {}]]), store: { findTerminal: () => ({ project }), setTerminalOrder: (id, ids) => saved.push([id, ids]) } });
  Object.assign(context, createPublicState(context));
  assert.deepEqual([...context.shownTerminalIds(project)], ['b', 'p', 'a'], 'dragged ones first, in that order; the rest as opened');
  context.reorderTerminals('p', ['a', 'p', 'b']);
  assert.deepEqual(saved, [['p', ['a', 'p', 'b']]]);
  for (const ids of [['a', 'b'], ['a', 'b', 'x'], ['a', 'a', 'b'], null]) assert.throws(() => context.reorderTerminals('p', ids), /终端已变化/);
});

