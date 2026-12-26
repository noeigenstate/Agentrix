'use strict';
// What the lead reads of its roles (role-tools.cjs toolResultText): a reply leaves out what tells it nothing and keeps every difference.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { PassThrough } = require('node:stream');
const { createRoleTools, serve } = require('../integration/role-tools.cjs');
const { renderDispatchLine } = require('../integration/dispatch.cjs');
const { writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { started, ended } = require('./helpers/dispatch-events.cjs');

// The text a lead gets for a tool's result, and proof that the result itself is left whole.
async function reply(name, result) {
  const whole = structuredClone(result), output = new PassThrough();
  let text;
  output.on('data', line => { ({ text } = JSON.parse(line).result.content[0]); });
  const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } });
  await serve({ roles: { tools: { [name]: async () => result } }, input: PassThrough.from([request + '\n']), output });
  assert.deepEqual(result, whole);
  assert.equal(text, JSON.stringify(JSON.parse(text)), 'no indentation');
  return JSON.parse(text);
}

const seat = { model: 'opus', effort: 'high', fast: false }, seen = { ...seat, model: 'claude-opus-5-6' };
const routing = fields => ({ ...seen, source: 'observed', requested: seat, effective: seat, observed: seen, verdict: 'ok', ...fields });
const endLine = (fields, reason) => renderDispatchLine(ended('r1', reason, { scope: { state: 'ok', count: 0, files: [] }, routing: 'ok',
  rate: { outputTokens: 1200, activeMs: 9000 }, audit: { changed: 2, added: ['a.js'], addedCount: 1, deleted: 0 }, ...fields }));
const row = fields => ({ id: 'r1', seat: 'backend', title: 'T', state: 'ended', seconds: 9, startSeconds: 1, refused: [], routing: routing(),
  end: endLine(), reason: 'exit', outcome: 'handed back', ...fields });
const lean = { id: 'r1', seat: 'backend', title: 'T', state: 'ended', seconds: 9, startSeconds: 1, reason: 'exit', outcome: 'handed back' };

test('an uneventful run is told without its routing, end line, empty lists and bookkeeping, in every role reply', async () => {
  const verification = { ran: [{ command: 'a', result: 'pass', note: '' }, { command: 'b', result: 'fail', note: 'n' }], unverified: ['c'] };
  const handback = { source: 'finish-role', answer: 'Done', needsDecision: [], needsApproval: [], risks: [], deadEnds: [], findings: ['f'], verification };
  assert.deepEqual(await reply('role_result', row({ ...handback, calls: 2, at: 5 })), { ...lean, answer: 'Done', findings: ['f'], verification });
  assert.deepEqual(await reply('wait_roles', [row()]), [lean]);
  assert.deepEqual(await reply('roles_status', { roles: [row()], earlierEnded: 0 }), { roles: [lean], earlierEnded: 0 });
  const failed = [{ index: 1, seat: 'qa', title: 'U', error: 'refused' }], start = { id: 'r1', seat: 'backend', title: 'T', state: 'starting' };
  const batch = await reply('start_roles', { started: [{ ...start, routing: routing() }], failed });
  assert.deepEqual(batch, { started: [start], failed });
  // claude-sdk/query.cjs startFailed leaves the lead its turn by this text.
  assert.match(JSON.stringify(batch), /"failed":\s*\[\s*\{/);
  assert.deepEqual(await reply('role_result', { available: false, reason: 'memory_db_missing' }), { available: false, reason: 'memory_db_missing' });
});

test('every difference stays: routing that is not confirmed, an unusual end, filled lists, last words and helper exits', async () => {
  const other = { ...seen, model: 'claude-sonnet-5-5' };
  for (const [given, told] of [
    [routing({ ...other, observed: other, verdict: 'mismatch' }), { ...other, source: 'observed', requested: seat, verdict: 'mismatch' }],
    [routing({ effort: null, effective: { ...seat, effort: 'low' }, verdict: 'mismatch' }),
      { ...seen, effort: null, source: 'observed', requested: seat, effective: { ...seat, effort: 'low' }, verdict: 'mismatch' }],
    [routing({ verdict: 'unverified' }), { ...seen, source: 'observed', requested: seat, verdict: 'unverified' }],
    [routing({ ...seat, source: 'configured', observed: null }), { ...seat, source: 'configured', requested: seat, verdict: 'ok' }],
  ]) assert.deepEqual((await reply('role_result', row({ routing: given }))).routing, told);
  const audit = { changed: 2, added: [], addedCount: 0, deleted: 0 };
  for (const end of [endLine({ exitCode: 1 }), endLine({}, 'killed'), endLine({ routing: 'mismatch' }), endLine({ refused: { count: 1, first: { action: 'x' } } }),
    endLine({ scope: { state: 'out-of-scope', count: 1, files: ['z'] } }), endLine({ audit: { ...audit, deleted: 1 } }), endLine({ audit: { ...audit, overSmall: true } }),
    endLine({ interventions: 1 }), endLine({ treeStopFailure: 'left' }), endLine({ gitChange: { before: null, after: null, refsUnavailable: true } }),
    'lost: unknown run r1']) assert.equal((await reply('wait_roles', [row({ end })]))[0].end, end);
  const kept = { refused: [{ action: 'x' }], needsDecision: [{ question: 'q' }], needsApproval: [{ action: 'a' }], risks: [{ kind: 'access' }],
    deadEnds: [{ tried: 't' }], source: 'final-text', failed: true, lastWords: 'NOT_FOUND', stoppedBy: 'lead', helperExitCode: null, helperLogTail: [] };
  const told = await reply('role_result', row(kept));
  assert.deepEqual(Object.fromEntries(Object.keys(kept).map(key => [key, told[key]])), kept);
  assert.equal((await reply('role_result', row({ needsDecision: null }))).needsDecision, null, 'an unknown decision is not an empty one');
});

test('start_role says which speed was lowered, in the start line’s words, whether or not the start waits for the role', async t => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-role-replies-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const bootstrap = path.join(folder, 'pane.json'), sessionKey = randomUUID(), write = (suffix, text) => fs.writeFileSync(bootstrap + suffix, text, { mode: 0o600 });
  write('', JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath: folder, sessionKey, pipeName: 'fixture' }));
  write('.mode', 'conductor\n');
  const lowered = { fast: { from: 'ultrafast', to: true } }, developer = { model: 'gpt-6.1-sol', effort: 'high', fast: true };
  write('.seats', JSON.stringify({ orchestrator: seat, developer: { ...developer, lowered }, qa: developer }));
  const engine = async (args, { beforeLaunch, onLaunched, onEvent }) => {
    if (args[0] === 'wait') return;
    const id = randomUUID();
    await beforeLaunch(id); onLaunched?.(id);
    onEvent(started(id));
  };
  const { tools } = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: folder, engine, tempRoot: folder, projectFacts: () => '' });
  const role = { seat: 'developer', title: 'T', brief: 'Look.', readOnly: true };
  assert.equal((await tools.start_role(role)).lowered, 'fast lowered from ultrafast to on');
  writeLeadTurn(bootstrap, { leadTurn: { id: randomUUID(), state: 'owner', inputs: [] }, spec: { sessionKey }, ownerInputs: new Map() });
  const { started: [first, second] } = await tools.start_roles({ roles: [role, { ...role, seat: 'qa' }] });
  assert.deepEqual([first.state, first.lowered, second.lowered], ['starting', 'fast lowered from ultrafast to on', undefined]);
});
