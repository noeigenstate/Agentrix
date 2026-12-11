'use strict';
// A native Antigravity lead's turn, as its role tools read it and its batch is listed (lead-runs.cjs, router.cjs leadTurnEnded):
// followed through the real agy session and the session router. A turn ends and lists its batch however agy ends it: a normal end,
// an end after which a queued message starts the next turn, a prompt agy refuses with an error, and an end whose stop reason is
// empty or too long. A turn end the router still refuses as malformed ends the turn too, and is logged.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Transform } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { readLeadTurn, leadTurnFile } = require('../electron/features/agents/lead-runs.cjs');
const { temporary, recordEvents } = require('./helpers/agy-runtime.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const SOON = 5000;
const server = path.resolve(__dirname, 'fixtures/agy-acp/server.cjs');

// The fake agy, its next prompt reply changed by `reply`: { stopReason } replaces the stop reason, { error } answers with that error.
function agyProcess(trace, reply) {
  return (_file, args, options) => {
    const child = spawn(process.execPath, [server, trace, 'owner', ...args], options);
    let buffer = '';
    child.stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, done) {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      done(null, lines.map(line => {
        const message = JSON.parse(line), change = reply.next;
        if (!change || typeof message.result?.stopReason !== 'string') return line + '\n';
        reply.next = null;
        return JSON.stringify(change.error ? { jsonrpc: '2.0', id: message.id, error: change.error }
          : { ...message, result: { ...message.result, stopReason: change.stopReason } }) + '\n';
      }).join(''));
    } }));
    return child;
  };
}

async function agyLead(t, { corrupt = false } = {}) {
  const cwd = await temporary(t), bootstrap = path.join(cwd, 'pane.json'), sessionKey = randomUUID(), reply = { next: null };
  fs.writeFileSync(bootstrap, JSON.stringify({ sessionKey }), { mode: 0o600 });
  const factory = createAgyRuntime({ resolveExecutable: () => 'fake-agy', spawnProcess: agyProcess(path.join(cwd, 'protocol.jsonl'), reply) });
  // `corrupt`: the turn ends the session reports carry a status the router refuses.
  const runtimes = { ...factory, create: (spec, emit) => factory.create(spec, event => emit(corrupt && event.type === 'turn.completed'
    ? { ...event, payload: { ...event.payload, status: 'finished' } } : event)) };
  const ended = [], logged = [], events = recordEvents();
  const router = createRouter({ agy: runtimes, claude: {}, settings: { get: () => ({}) }, emit: events.emit,
    diagnosticLog: { record: entry => logged.push(entry) }, leadTurnEnded: (_spec, turn) => { ended.push(turn); },
    resolveSpec: id => ({ owner: 'gui', agent: 'agy', projectId: 'project', terminalId: id, cwd, geminiDir: path.join(cwd, 'profile'),
      model: 'gemini-3.8-flash', effort: 'low', permissions: 'ask', bootstrapFile: bootstrap, sessionKey }) });
  const { runtimeSessionId } = await router.start('pane', { agent: 'agy' });
  return { reply, ended, logged, events, router, bootstrap, runtimeSessionId,
    send: text => router.send('pane', runtimeSessionId, { clientMessageId: randomUUID(), text }, 'owner') };
}

const completions = lead => lead.events.all.filter(event => event.type === 'turn.completed').map(event => event.payload);

test('agy: a normal end and an end that starts a queued turn each end the lead\'s turn and list its batch', { timeout: 20000 }, async t => {
  const lead = await agyLead(t);
  try {
    const opened = lead.events.wait(event => event.type === 'request.opened');
    await lead.send('ALLOW');
    const { requestId } = (await opened).payload;
    const first = readLeadTurn(lead.bootstrap).id;
    assert.equal((await lead.send('OK')).status, 'queued', 'the next message waits for the running turn');
    await lead.router.answer('pane', lead.runtimeSessionId, requestId, { decision: 'allow' });
    await waitFor(() => lead.ended.length === 2, 'both turns end', SOON);
    assert.equal(lead.ended[0], first);
    assert.notEqual(lead.ended[1], first, 'the queued message runs as a turn of its own');
    assert.equal(fs.existsSync(leadTurnFile(lead.bootstrap)), false);
    assert.deepEqual(completions(lead).map(payload => payload.status), ['completed', 'completed']);
  } finally { await lead.router.close(); }
});

test('agy: a prompt agy answers with an error, or ends with an empty or overlong stop reason, still ends the lead\'s turn', { timeout: 20000 }, async t => {
  const lead = await agyLead(t);
  try {
    const replies = [{ error: { code: -32603, message: 'Internal error: '.padEnd(400, 'x') } }, { stopReason: '' }, { stopReason: 'r'.repeat(400) }];
    for (const [index, change] of replies.entries()) {
      lead.reply.next = change;
      await lead.send('OK');
      await waitFor(() => lead.ended.length === index + 1, `turn ${index + 1} ends`, SOON);
    }
    const ends = completions(lead);
    assert.equal(ends.length, 3, 'no turn end is refused');
    for (const payload of ends) {
      assert.equal(payload.status, 'failed');
      assert.ok(typeof payload.terminalReason === 'string' && payload.terminalReason.length > 0 && payload.terminalReason.length <= 160, payload.terminalReason);
    }
    assert.equal(ends[2].terminalReason, 'r'.repeat(160), 'an overlong reason is cut, not replaced');
    assert.equal(fs.existsSync(leadTurnFile(lead.bootstrap)), false);
  } finally { await lead.router.close(); }
});

test('agy: a turn end the router refuses as malformed still ends the lead\'s turn, once, and is logged', { timeout: 20000 }, async t => {
  const lead = await agyLead(t, { corrupt: true });
  try {
    await lead.send('OK');
    await waitFor(() => lead.ended.length === 1, 'the turn ends', SOON);
    assert.equal(fs.existsSync(leadTurnFile(lead.bootstrap)), false);
    await waitFor(() => lead.logged.some(entry => entry.event === 'turn_end_refused'), 'the refused end is logged', SOON);
    await lead.send('OK');
    await waitFor(() => lead.ended.length === 2, 'the next turn ends too', SOON);
    assert.notEqual(lead.ended[1], lead.ended[0]);
  } finally { await lead.router.close(); }
});
