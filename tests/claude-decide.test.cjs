// R2: decide() is the one path decision (I1). Pure, table-driven: each fact set, setting and session option gives one path
// and a coded reason, and no other module decides.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { decide, workerToolArgs, workerToolEnvironment } = require('../electron/features/claude-runtime/decide.cjs');
const { fact } = require('../electron/features/claude-runtime/facts.cjs');
const { codesOf } = require('../electron/shared/reason.cjs');

const root = path.join(__dirname, '..');
const of = (name, code, fields) => fact(name, code, { source: 'test', observedAt: 1, ...fields });
test('CLI roles at both access levels allow shells and deny three Git operations on each shell', () => {
  const writable = 'EnterPlanMode,Agent,Task,ExitPlanMode,AskUserQuestion';
  const denied = 'Edit,Write,MultiEdit,NotebookEdit,EnterPlanMode,Agent,Task,ExitPlanMode,AskUserQuestion,mcp__*';
  const bash = 'Bash(git commit *),Bash(git push *),Bash(git reset *--hard*)';
  const powershell = 'PowerShell(git commit *),PowerShell(git push *),PowerShell(git reset *--hard*)';
  assert.deepEqual(workerToolArgs(true, 'win32'), ['--tools', 'Read,Glob,Grep,LS,Bash,PowerShell',
    '--allowedTools', 'Read,Glob,Grep,LS,Bash,PowerShell', '--disallowedTools', [denied, bash, powershell].join(',')]);
  assert.deepEqual(workerToolArgs(true, 'linux'), ['--tools', 'Read,Glob,Grep,LS,Bash',
    '--allowedTools', 'Read,Glob,Grep,LS,Bash', '--disallowedTools', [denied, bash].join(',')]);
  assert.deepEqual(workerToolArgs(false, 'win32'), ['--allowedTools', 'Read,Glob,Grep,LS,Bash,PowerShell',
    '--disallowedTools', [writable, bash, powershell].join(',')]);
  assert.deepEqual(workerToolArgs(false, 'linux'), ['--allowedTools', 'Read,Glob,Grep,LS,Bash', '--disallowedTools', [writable, bash].join(',')]);
});

test('PowerShell defaults on for Windows CLI workers when the environment has no preference', () => {
  const env = {}, optedOut = { claude_code_use_powershell_tool: '0' };
  assert.deepEqual(workerToolEnvironment(env, 'win32'), { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' });
  assert.deepEqual(env, {});
  assert.equal(workerToolEnvironment(optedOut, 'win32'), optedOut);
  assert.equal(workerToolEnvironment(env, 'linux'), env);
});

// Each fact decide() reads, in the order it explains a refusal. No saved key is no fact: Claude Code's own sign-in runs then.
const FACTS = {
  invalid_key: of('key', 'invalid_key'),
  cli: of('cli', 'native_cli_required'), cli_old: of('cli', 'cli_too_old'),
  billing: of('billing', 'billing_identity_mismatch', { message: 'Claude Code 用的是 /login 登录的密钥。' }),
  credits: of('limit', 'credits_exhausted', { trial: 'trial-1', message: '控制台余额不足。' }), account: of('limit', 'account_limit'),
  rate: of('rate', 'rate_limited'),
};
const ORDER = ['invalid_key', 'cli', 'cli_old', 'billing', 'credits', 'account', 'rate'];
// Every fact set of one or two facts the resolver can hold together (one per name), and none; each pair is given last first.
const SETS = [[], ...ORDER.map(name => [name]), ...ORDER.flatMap((a, i) => ORDER.slice(i + 1).filter(b => FACTS[a].name !== FACTS[b].name).map(b => [b, a]))];

test('every fact set × owner × trial × running combination gives one path and a coded reason', () => {
  for (const names of SETS) for (const owner of ['gui', 'dispatch']) for (const trial of [null, 'trial-1']) for (const running of [false, true]) {
    const label = JSON.stringify({ names, owner, trial, running });
    const facts = names.map(name => FACTS[name]), before = JSON.stringify(facts);
    const decision = decide(facts, { owner, trial, running });
    assert.deepEqual(decide(facts, { owner, trial, running }), decision, `${label}: the same answer twice`);
    assert.equal(JSON.stringify(facts), before, `${label}: the facts are not changed`);
    // What should keep the session off the API: every fact but those it is excused from, and the CLI for a running one.
    const excused = name => owner === 'dispatch' && name === 'credits' || trial === 'trial-1' && name === 'credits' || running && name.startsWith('cli');
    const first = ORDER.find(name => names.includes(name) && !excused(name));
    if (!first) { assert.deepEqual([decision.path, decision.reason], ['api', null], label); continue; }
    // A running session stays on its path to say which provider limit stopped it; anything else is refused.
    assert.equal(decision.path, running && ['credits', 'account', 'rate'].includes(first) ? 'api' : null, label);
    assert.equal(decision.reason, FACTS[first].reason, `${label}: the first fact explains it`);
    assert.deepEqual(decision.blockers, ORDER.filter(name => names.includes(name) && !excused(name)).map(name => FACTS[name].reason), label);
  }
  assert.equal(decide([FACTS.invalid_key, FACTS.billing, FACTS.credits], { agent: 'codex' }).path, 'native', 'Codex reads only its CLI');
  assert.equal(decide([FACTS.cli_old], { agent: 'codex' }).path, null, 'a Codex CLI that cannot run refuses Codex');
  assert.deepEqual([decide([]).path, decide([]).reason], ['api', null], 'no fact at all, a missing key included, runs Claude');
});

test('every refused path carries a code from the claude table, and the windows are told the names they know', () => {
  const codes = codesOf('claude');
  for (const names of SETS) {
    const decision = decide(names.map(name => FACTS[name]));
    if (decision.path === 'api') continue;
    assert.ok(codes.includes(decision.reason.code), `${decision.reason.code} is a claude code`);
    for (const blocker of decision.blockers) assert.ok(codes.includes(blocker.code), blocker.code);
  }
  // What the windows receive is unchanged: a fact's sentence when it has one, a few codes' old sentences, else the bare name.
  const wire = value => decide([value]).wire;
  assert.equal(wire(FACTS.billing), FACTS.billing.message);
  assert.equal(wire(FACTS.invalid_key), 'invalid_key');
  assert.equal(wire(FACTS.cli), 'native_cli_required');
  assert.equal(wire(FACTS.cli_old), 'Claude Code 版本过低，请升级到 2.1.317 或更高');
  assert.equal(wire(of('key', 'api_unreachable')), '无法连接 Anthropic API。');
  assert.equal(decide([FACTS.credits], { running: true }).wire, 'credits_exhausted', 'a running session names its limit');
});

// The dispatcher's worker and the runtime's wrapper may still read the API state in apiState('s shape; nothing else decides,
// and what excuses a fact (excused() inside decide.cjs) is never asked anywhere else.
const LEGACY = ['electron/features/native-session/worker.cjs', 'electron/features/claude-sdk/index.cjs'];
test('apiState( and excused( decide nowhere but decide.cjs, and choosePath( is gone', () => {
  const found = [];
  for (const folder of ['electron', 'src', 'integration']) {
    for (const name of fs.readdirSync(path.join(root, folder), { recursive: true })) {
      const file = path.join(folder, name).split(path.sep).join('/');
      if (!/\.(?:cjs|mjs|js|ts|tsx)$/.test(file) || file === 'electron/features/claude-runtime/decide.cjs') continue;
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      if (/\bchoosePath\(/.test(source) || !LEGACY.includes(file) && /\bapiState\(/.test(source) || /\bexcused\(/.test(source)) found.push(file);
    }
  }
  assert.deepEqual(found, []);
});
