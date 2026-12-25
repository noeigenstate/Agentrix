require('./fixtures/team-isolation.cjs');
// What the owner chose for a seat is what its role runs with, or the start is refused with the reason.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { argumentsOf, renderDispatchStart, WorkerOutput } = require('../integration/dispatch.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');

const REASON = 'this account does not offer the model';
const seats = {
  orchestrator: { model: 'opus', effort: 'high' },
  researcher: { model: 'gemini-3.6-flash', effort: 'high', unavailable: REASON },
  developer: { model: 'gpt-6.2-sol', effort: 'xhigh' },
  writer: { model: 'opus', effort: 'max', fast: false },
};
const parse = (agent, seat, ...flags) => argumentsOf([agent, '--role', 'review', '--title', 'T', '--seat', seat, '--cwd', os.tmpdir(),
  '--brief', 'b.md', '--out', 'o.md', '--read-only', ...flags], { AGENTRIX_SEATS: JSON.stringify(seats) });
const refused = { message: `Seat researcher cannot start with gemini-3.6-flash at high: ${REASON}` };

test('a seat whose choice cannot run refuses its start with seat, model, depth and reason, whatever model the caller names', () => {
  assert.throws(() => parse('agy', 'researcher'), refused);
  assert.throws(() => parse('codex', 'researcher', '--model', 'gpt-6.2-sol', '--effort', 'high'), refused);
});

test('no other provider, model, depth or speed replaces the choice of a seat', () => {
  assert.throws(() => parse('claude', 'developer', '--model', 'opus', '--effort', 'high'), /\[developer\] uses codex\. Run the dispatch helper with codex\./);
  for (const flags of [[], ['--effort', 'low'], ['--model', 'gpt-6.2-sol', '--effort', 'low'], ['--effort-cap', 'low'],
    ['--model', 'gpt-6.1-mini', '--effort', 'low'], ['--model', 'opus'], ['--fast']]) {
    const { model, effort, fast } = parse('codex', 'developer', ...flags);
    assert.deepEqual([model, effort, fast], ['gpt-6.2-sol', 'xhigh', false], flags.join(' '));
  }
  const claude = argumentsOf(['claude', '--role', 'review', '--title', 'T', '--seat', 'writer', '--cwd', os.tmpdir(), '--brief', 'b.md', '--out', 'o.md',
    '--permission', 'plan', '--model', 'gpt-6.2-sol', '--effort', 'low', '--fast'], { AGENTRIX_SEATS: JSON.stringify(seats) });
  assert.deepEqual([claude.model, claude.effort, claude.fast], ['opus', 'max', false]);
});

test('without a seat the flags are what runs', () => {
  const { model, effort, fast } = argumentsOf(['codex', '--role', 'review', '--title', 'T', '--cwd', os.tmpdir(), '--brief', 'b.md', '--out', 'o.md',
    '--model', 'gpt-6.1-mini', '--effort', 'low', '--fast'], { AGENTRIX_SEATS: JSON.stringify(seats) });
  assert.deepEqual([model, effort, fast], ['gpt-6.1-mini', 'low', true]);
});

test('start_role refuses an unavailable seat before anything launches and ignores a retired depth', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-seat-choice-')), bootstrap = path.join(root, 'boot.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(bootstrap, JSON.stringify({ sessionKey: 'synthetic' }), { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n');
  fs.writeFileSync(bootstrap + '.seats', JSON.stringify(seats));
  const calls = [];
  const { tools } = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: root, tempRoot: root, projectFacts: () => '', engine: async (args, context) => {
    calls.push(args);
    context.onEvent({ type: 'dispatch.started', id: 'run-1' });
    return 0;
  } });
  await assert.rejects(tools.start_role({ seat: 'researcher', title: 'T', brief: 'Look.', readOnly: true }), refused);
  assert.equal(calls.length, 0);
  await tools.start_role({ seat: 'developer', title: 'T', brief: 'Look.', readOnly: true, effort: 'low' }).catch(() => {});
  // The helper takes the depth from the seat itself.
  assert.ok(calls[0].includes('developer') && !calls[0].some(arg => arg.startsWith('--effort')));
});

test('a depth nothing has shown is unverified, and a different one is a mismatch', () => {
  const declared = { model: 'gpt-6.2-sol', effort: 'xhigh', fast: false };
  const line = effective => renderDispatchStart({ agent: 'codex', title: 'T', role: 'review', pid: 1, session: 's', modelSource: 'configured', effective,
    routing: { verdict: 'unverified', declared, fallback: false, unverified: ['effort'] }, declared, model: null, effort: null, fast: null });
  assert.doesNotMatch(line({ model: 'gpt-6.2-sol', effort: null, fast: false }), /MISMATCH|routing ok/);
  assert.match(line({ model: 'gpt-6.2-sol', effort: 'medium', fast: false }), /MISMATCH/);
});

test('a Claude depth is unreported until its session reports one, which then stays', () => {
  const output = new WorkerOutput('claude');
  output.nativeRouting({ observed: { model: 'claude-opus-5' } });
  assert.equal(output.routing().effort, null);
  output.nativeRouting({ observed: { model: 'claude-opus-5', effort: 'high', fast: false } });
  assert.equal(output.routing().effort, 'high');
  output.nativeRouting({ observed: { model: 'claude-opus-5' } });
  assert.equal(output.routing().effort, 'high', 'a later report without a depth keeps it');
});
