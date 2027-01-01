// What a native turn hands on about its files (electron/features/terminal-events/shell-events.cjs). No CLI runs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');

test('a turn of a conversation tells when it begins, and at its end its inputs, its edited files and whether anything else ran', () => {
  const heard = [], kept = [], rounds = [], project = { id: 'p', path: '/p' }, spec = { owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', cwd: '/p', runtimeSessionId: 'r' };
  const events = createShellEvents({ sessions: new Map(), nativeSpecs: new Map(), store: { projects: [project], findTerminal: () => null }, recordMemoryRound: (...round) => rounds.push(round),
    turnFiles: { began: (_spec, { id, at }) => heard.push(['began', id, at]), worked: (_spec, { id, files, inputs, acted }) => kept.push([id, [...files.keys()], inputs.size, !!acted]),
      ended: (_spec, { id, files, inputs, acted }, at) => heard.push(['ended', id, at, [...files.keys()], [...inputs.values()].map(({ text }) => text), !!acted]) } });
  let at = 0;
  const send = (turnId, type, payload, more) => events.observeNativeMemory(spec, { type, turnId, payload, transport: 'claude-sdk', providerSessionId: 's', receivedAtMs: ++at, ...more });
  const item = (turnId, kind, content, itemId = kind) => send(turnId, 'item.upsert', { kind, status: 'completed', content }, { itemId });
  const turn = (id, ...items) => {
    events.rememberNativeInput(spec, { clientMessageId: `in-${id}`, text: `open ${id}` }, 'system');
    send(id, 'turn.started', { clientMessageId: `in-${id}` });
    for (const [kind, content, itemId] of items) item(id, kind, content, itemId);
    send(id, 'turn.completed', { status: 'completed' });
  };
  turn('a', ['file-change', { changes: [{ path: 'src/a.js', kind: 'edit' }] }], ['tool', { name: 'mcp__agentrix__start_role' }],
    ['tool', { name: 'Read' }], ['tool', { name: 'start_role', server: 'agentrix' }]);
  turn('b', ['command', { command: 'npm i' }]);
  turn('c', ['command', { command: 'ls' }, 'shell:1'], ['tool', { name: 'mcp__files__move' }]);
  send('old', 'turn.started', {}, { replay: true });
  assert.deepEqual(heard, [['began', 'a', 1], ['ended', 'a', 6, ['src/a.js'], ['open a'], false], ['began', 'b', 7], ['ended', 'b', 9, [], ['open b'], true],
    ['began', 'c', 10], ['ended', 'c', 13, [], ['open c'], true]]);
  assert.deepEqual(kept, [['a', ['src/a.js'], 1, false], ['b', [], 1, true], ['c', [], 1, true]], 'each file as it arrives, and the first command');
});
