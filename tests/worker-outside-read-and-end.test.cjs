const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { workerRefusal, workerToolArgs, READ_TOOLS } = require('../electron/features/cli-adapters/workers.cjs');
const { createPolicy } = require('../electron/features/claude-sdk/policy.cjs');
const { createRequests } = require('../electron/features/agy-acp/requests.cjs');
const { workerPermission } = require('../integration/agent-event.cjs');
const { endReason } = require('../integration/dispatch.cjs');
const { validDispatch, acceptDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { outcomeOf } = require('../electron/features/dashboard/summary.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const en = require('../electron/locales/en.json');

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-read-end-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  return { root: dir, project };
}

test('shared workerRefusal allows valid reads outside the project while keeping write and git guards', t => {
  const { root, project } = tempDir(t);
  const outside = path.join(root, 'outside.txt');
  for (const readOnly of [true, false]) {
    for (const target of [outside, '../outside.txt', '~/.claude/settings.json']) {
      assert.equal(workerRefusal({ cwd: project, readOnly, allow: ['src/**'] }, { operation: 'read', paths: [target] }), null, `${readOnly}:${target}`);
    }
    assert.equal(workerRefusal({ cwd: project, readOnly, allow: ['src/**'] }, { operation: 'read', paths: [''] }), 'invalid_path');
    assert.equal(workerRefusal({ cwd: project, readOnly, allow: ['src/**'] }, { operation: 'read', paths: ['bad\0path'] }), 'invalid_path');
    assert.equal(workerRefusal({ cwd: project, readOnly, allow: ['src/**'] }, { operation: 'command', command: 'git push' }), 'git_forbidden');
  }
  assert.equal(workerRefusal({ cwd: project, readOnly: false, allow: ['src/**'] }, { operation: 'edit', paths: [outside] }), 'outside_worktree');
  assert.equal(workerRefusal({ cwd: project, readOnly: false, allow: ['src/**'] }, { operation: 'edit', paths: ['other.txt'] }), 'outside_scope');
  assert.equal(workerRefusal({ cwd: project, readOnly: true, allow: ['**'] }, { operation: 'edit', paths: ['src/a.txt'] }), 'read_only');
});

test('endReason distinguishes clean completion with refusals from refusal-blocked runs', () => {
  const base = { unconfirmed: false, stopped: false, spawnError: false, capacity: false, killedBy: null,
    failed: false, code: 0, outOfScope: false, refused: true, hasResult: true, approvalBlocked: false };
  assert.equal(endReason(base), 'exit', 'clean exit with result and no approval block');
  assert.equal(endReason({ ...base, failed: true, code: 1, hasResult: false }), 'permission', 'failed turn/process with refusal and no result');
  assert.equal(endReason({ ...base, failed: true, code: 1, hasResult: true }), 'error', 'failed process with result stays error');
  assert.equal(endReason({ ...base, hasResult: false }), 'permission', 'exit 0 with refusal and no result');
  assert.equal(endReason({ ...base, approvalBlocked: true }), 'permission', 'exit 0 with refusal and self-reported approval block');
  assert.equal(endReason({ ...base, refused: false, approvalBlocked: true }), 'exit', 'no actual refusal stays exit');
});

test('dispatch-end refusal category validates, reaches AgentCalls failure, and renders clear human text', () => {
  const id = randomUUID(), session = { terminalId: 'term-1', sessionKey: 'secret', agent: 'claude' };
  const calls = new AgentCalls({ local: false, terminalId: 'term-1' });
  const start = { type: 'dispatch-start', id, projectId: 'term-1', sessionKey: 'secret', agent: 'claude', role: '执行',
    title: 'Blocked task', cwd: '/repo', brief: '/repo/brief.md', out: '/repo/out.md', sessionId: 's-1',
    model: 'claude-sonnet-5-5', effort: 'high', fast: false, startedAt: 1000 };
  assert.equal(acceptDispatch(session, start, calls), true);

  const end = { type: 'dispatch-end', id, projectId: 'term-1', sessionKey: 'secret', model: 'claude-sonnet-5-5',
    effort: 'high', fast: false, reason: 'permission', refusal: 'read_only',
    refused: [{ action: 'Edit: a.txt', reason: 'read_only' }], exitCode: 0, endedAt: 2000, outputTokens: 10, activeMs: 500 };
  assert.equal(validDispatch(end), true);
  assert.equal(validDispatch({ ...end, reason: 'exit', refusal: 'read_only' }), false);
  assert.equal(validDispatch({ ...end, refusal: 'BAD CODE!' }), false);
  assert.equal(acceptDispatch(session, end, calls), true);

  const item = calls.snapshot().flatMap(group => group.items).find(entry => entry.id === `dispatch:${id}`);
  assert.deepEqual(item.failure, { reason: 'permission', exitCode: 0, refusal: 'read_only' });

  // Clean exit with mid-run refusal has no failure on the card.
  const id2 = randomUUID();
  assert.equal(acceptDispatch(session, { ...start, id: id2, title: 'Clean task' }, calls), true);
  assert.equal(acceptDispatch(session, { ...end, id: id2, reason: 'exit', refusal: undefined }, calls), true);
  const item2 = calls.snapshot().flatMap(group => group.items).find(entry => entry.id === `dispatch:${id2}`);
  assert.equal(item2.failure, null);

  // UI wording + English translations for every refusal category.
  const icons = new Proxy({}, { get: () => () => null });
  const { failureWord } = rendererLoader({
    '@phosphor-icons/react': icons, './i18n': { t: text => text }, './AgentBrandIcon': { brandIconOf: () => () => null },
  }, /^\..*(?<!\.css)$/)('src/features/agents/AgentCalls.tsx');
  for (const code of ['outside_scope', 'outside_worktree', 'read_only', 'git_forbidden', 'commands_disabled',
    'unsupported_tool', 'unknown_tool', 'invalid_path', 'invalid_command', 'approval_required', 'needs approval', undefined]) {
    const label = failureWord({ reason: 'permission', exitCode: 0, ...(code ? { refusal: code } : {}) });
    assert.match(label, /^未完成：/, String(code));
    assert.equal(typeof en[label], 'string', `missing en.json for ${label}`);
  }
});

test('dashboard outcomeOf scores clean runs by checks, marks permission-blocked runs unfinished, and preserves legacy scored records', () => {
  const base = { agent: 'claude', model: 'claude-sonnet-5-5', source: 'dispatch', exitCode: 0, outOfScope: 0 };
  assert.equal(outcomeOf({ ...base, reason: 'exit', checks: { passed: 1, failed: 0, skipped: 0 } }), 'passed');
  assert.equal(outcomeOf({ ...base, reason: 'permission', exitCode: 0 }), 'unfinished');
  assert.equal(outcomeOf({ ...base, reason: 'permission', exitCode: 1 }), 'unfinished');
  assert.equal(outcomeOf({ ...base, reason: 'permission', exitCode: 0, checks: { passed: 2, failed: 0, skipped: 0 } }), 'passed');
  assert.equal(outcomeOf({ ...base, reason: 'permission', exitCode: 0, checks: { passed: 0, failed: 1, skipped: 0 } }), 'failed');
});
