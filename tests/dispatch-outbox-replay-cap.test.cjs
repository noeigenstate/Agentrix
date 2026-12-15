require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { DispatchInbox } = require('../electron/features/agents/dispatch-inbox.cjs');
const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');

for (const acknowledged of [0, 2]) {
  test(`a restored outbox past its replay cap (ack ${acknowledged}) keeps its sequence whole, so main applies the end`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-replay-cap-')), id = randomUUID(), applied = [], refused = [];
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const channel = { directory, projectId: 'pane', sessionKey: randomUUID(), recover: true };
    const helper = new DispatchOutbox({ ...channel, id });
    const routing = { model: 'opus', effort: 'high', fast: false };
    helper.append({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Task',
      cwd: directory, worktree: directory, requested: routing, source: 'dispatch', at: Date.now() });
    helper.append({ type: 'dispatch-start', id, agent: 'claude', role: '执行', title: 'Task', cwd: directory, brief: directory,
      out: directory, sessionId: 'session', startedAt: Date.now(), ...routing });
    let inbox = new DispatchInbox({ ...channel, apply: event => applied.push(event.type), refused: result => refused.push(result) });
    t.after(() => inbox.dispose());
    if (acknowledged) await inbox.sweep();
    else { inbox.dispose(); inbox = null; }
    for (let n = 1; n <= 257; n++) helper.append({ type: 'dispatch-rate', id, outputTokens: n, activeMs: n, padding: 'x'.repeat(2000) });
    helper.append({ type: 'dispatch-end', id, ...routing, reason: 'exit', exitCode: 0, endedAt: Date.now(), outputTokens: 257, activeMs: 257 });

    fs.rmSync(helper.directory, { recursive: true, force: true });
    helper.restoreDirectory();
    inbox ??= new DispatchInbox({ ...channel, apply: event => applied.push(event.type), refused: result => refused.push(result) });
    await inbox.sweep();
    assert.equal(applied.at(-1), 'dispatch-end');
    assert.deepEqual(refused, []);
    assert.ok(Buffer.byteLength(helper.replay.get('3.json') ?? '') < 400, 'the oldest progress frame is shrunk');
    inbox.dispose();
  });
}
