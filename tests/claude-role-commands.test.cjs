'use strict';
// A role's commands never wait for typed input, and one foreground command runs at most five minutes. The owner's sessions keep Claude Code's own rules.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { apiEnvironment } = require('../electron/features/claude-sdk/credentials.cjs');
const { queryOptions } = require('../electron/features/claude-sdk/query.cjs');
const { createPolicy } = require('../electron/features/claude-sdk/policy.cjs');
const { harness, opening, textBlock, finish } = require('./fixtures/claude-real.cjs');

const bash = process.platform === 'win32' ? process.env.AGENTRIX_TEST_BASH || 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const HEREDOC = "cat <<'E'\nhere\nE\ncat; echo end";

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-role-commands-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function optionsOf(t, changes = {}) {
  const abort = new AbortController(), spec = { owner: 'dispatch', cwd: directory(t), allow: ['**'], env: {}, ...changes };
  t.after(() => abort.abort());
  return { abort, spec, ...queryOptions(spec, { key: null, executable: process.execPath, abort, root: false, policy: createPolicy(spec),
    canUseTool: async () => ({ behavior: 'deny', message: 'unused' }) }) };
}
const settingsOf = options => typeof options.settings === 'string' ? JSON.parse(fs.readFileSync(options.settings, 'utf8')) : options.settings;
const ask = (options, input) => options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: input });

// Runs a command as Claude Code does: its environment script first, then the command in the same shell. Its input stays open, as a
// keyboard's does; one still waiting after `ms` is ended and says so.
function run(command, { cwd, envFile, ms = 15000 }) {
  const child = spawn(bash, ['-c', `${envFile ? '. "$ENV_SCRIPT" && ' : ''}eval "$ROLE_COMMAND"`],
    { cwd, env: { ...process.env, BASH_ENV: '', ENV_SCRIPT: envFile, ROLE_COMMAND: command }, windowsHide: true });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.stdin.end(); resolve('waiting'); }, ms);
    child.once('error', reject);
    child.once('close', code => { clearTimeout(timer); resolve({ code, output }); });
  });
}

test('a command that reads input returns at once in a real shell; pipes, redirects, folders, jobs and exit codes stay', async t => {
  const cwd = directory(t), own = path.join(cwd, "owner's env.sh");
  fs.mkdirSync(path.join(cwd, 'sub'));
  fs.writeFileSync(path.join(cwd, 'file.txt'), 'from file\n');
  fs.writeFileSync(own, 'export OWN=kept\n');
  const envFile = optionsOf(t, { env: { CLAUDE_ENV_FILE: own } }).env.CLAUDE_ENV_FILE;
  assert.equal(await run(HEREDOC, { cwd, ms: 1000 }), 'waiting', 'without the script the same command waits');
  for (const [command, output, code = 0] of [
    [HEREDOC, 'here\nend\n'], ['read answer; echo "got:$answer"', 'got:\n'], ['echo piped | cat', 'piped\n'], ['cat < file.txt', 'from file\n'],
    ['cd sub && basename "$PWD"', 'sub\n'], ['(cat; echo job) & wait', 'job\n'], ['echo out > sub/o; cat sub/o', 'out\n'],
    ['echo "$OWN"', 'kept\n'], ['echo no; exit 3', 'no\n', 3], ['false', '', 1],
  ]) assert.deepEqual(await run(command, { cwd, envFile }), { code, output }, command);
});

test('an environment script of the owner that is gone stops no command, and the private one goes with its session', async t => {
  const options = optionsOf(t, { env: { claude_env_file: path.join(os.tmpdir(), 'agx-no-such-script.sh') } }), envFile = options.env.CLAUDE_ENV_FILE;
  assert.equal('claude_env_file' in options.env, false, 'one spelling of the name is left');
  assert.deepEqual(await run('cat; echo end', { cwd: options.cwd, envFile }), { code: 0, output: 'end\n' });
  options.abort.abort();
  assert.equal(fs.existsSync(path.dirname(envFile)), false);
});

test('the command itself is never changed: a local role’s call is judged and answered as it was written', async t => {
  for (const readOnly of [false, true]) {
    const options = optionsOf(t, { readOnly });
    const allowed = await ask(options, { command: HEREDOC, timeout: 600000 });
    assert.deepEqual([allowed.hookSpecificOutput.permissionDecision, 'updatedInput' in allowed.hookSpecificOutput], ['allow', false]);
    assert.equal((await ask(options, { command: 'git push' })).hookSpecificOutput.permissionDecision, 'deny');
  }
});

test('a role’s foreground command has at most five minutes; a smaller limit of the owner stays', t => {
  for (const [env, max, standard] of [
    [{}, '300000'], [{ BASH_MAX_TIMEOUT_MS: '60000' }, '60000'], [{ bash_max_timeout_ms: '900000' }, '300000'],
    [{ BASH_MAX_TIMEOUT_MS: 'none' }, '300000'], [{ BASH_MAX_TIMEOUT_MS: '0' }, '300000'], [{ BASH_MAX_TIMEOUT_MS: '-5' }, '300000'],
    // Claude Code takes the larger of the two as its maximum.
    [{ BASH_DEFAULT_TIMEOUT_MS: '600000' }, '300000', '300000'], [{ BASH_DEFAULT_TIMEOUT_MS: '90000' }, '300000', '90000'],
  ]) {
    const seen = optionsOf(t, { env }).env;
    assert.deepEqual([seen.BASH_MAX_TIMEOUT_MS, seen.BASH_DEFAULT_TIMEOUT_MS, 'bash_max_timeout_ms' in seen], [max, standard, false], JSON.stringify(env));
  }
});

test('an SSH role gets both without a file or variable of this computer', async t => {
  const options = optionsOf(t, { kind: 'ssh' });
  assert.deepEqual(['CLAUDE_ENV_FILE', 'BASH_MAX_TIMEOUT_MS'].filter(name => name in options.env), []);
  const long = { command: HEREDOC, timeout: 600000, description: 'd' }, { hookSpecificOutput: answer } = await ask(options, long);
  assert.deepEqual([answer.permissionDecision, answer.updatedInput], ['allow', { ...long, timeout: 300000 }]);
  for (const input of [{ command: 'ls' }, { command: 'ls', timeout: 60000 }, { command: 'ls', timeout: 900000, run_in_background: true }]) {
    assert.equal('updatedInput' in (await ask(options, input)).hookSpecificOutput, false, JSON.stringify(input));
  }
  const refused = (await ask(options, { command: 'git push', timeout: 600000 })).hookSpecificOutput;
  assert.deepEqual([refused.permissionDecision, 'updatedInput' in refused], ['deny', false]);
  // The server's Claude Code runs this hook as the session starts, with the environment script it keeps for the session.
  const envFile = path.join(options.cwd, 'session.sh'), start = settingsOf(options).hooks.SessionStart[0].hooks[0].command;
  assert.deepEqual(await run(`CLAUDE_ENV_FILE='${envFile}'; ${start}`, { cwd: options.cwd }), { code: 0, output: '' });
  assert.deepEqual(await run(HEREDOC, { cwd: options.cwd, envFile }), { code: 0, output: 'here\nend\n' });
  assert.deepEqual(await run(`unset CLAUDE_ENV_FILE; ${start}`, { cwd: options.cwd }), { code: 0, output: '' }, 'a Claude Code without one starts as before');
});

test('the owner’s own sessions, lead or not, here or on a server, are unchanged', async t => {
  const env = { BASH_MAX_TIMEOUT_MS: '900000', BASH_DEFAULT_TIMEOUT_MS: '700000', CLAUDE_ENV_FILE: '/own/env.sh' };
  for (const changes of [{}, { kind: 'ssh' }, { roleServer: { command: process.execPath, args: ['lead'] } }]) {
    const options = optionsOf(t, { owner: 'gui', env, ...changes }), expected = apiEnvironment(env, null, 'gui');
    if (changes.kind) delete expected.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB;
    assert.deepEqual(options.env, expected);
    assert.equal('hooks' in settingsOf(options), false);
    assert.deepEqual(await ask(options, { command: HEREDOC, timeout: 900000 }), {});
  }
});

test('real Claude Code: a role’s command ends without input, and the project’s rules still judge the command as written',
  { skip: !process.env.AGENTRIX_REAL_CLAUDE && 'set AGENTRIX_REAL_CLAUDE', timeout: 60000 }, async t => {
    const commands = [HEREDOC, 'cd sub', 'basename "$PWD"', 'printf ask', 'whoami'], results = [], asked = [];
    let next = 0, bashTool;
    const f = await harness(t, data => {
      bashTool ??= data.tools?.find(tool => tool.name === 'Bash');
      const command = commands[next++];
      if (!command) return [opening(data), ...textBlock(0, 'DONE'), ...finish('end_turn')];
      return [opening(data), { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${next}`, name: 'Bash', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command, timeout: 10000 }) } },
        { type: 'content_block_stop', index: 0 }, ...finish('tool_use')];
    });
    for (const folder of ['sub', '.claude']) fs.mkdirSync(path.join(f.cwd, folder));
    fs.writeFileSync(path.join(f.cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { ask: ['Bash(printf:*)'], deny: ['Bash(whoami)'] } }));
    await f.run({ canUseTool: async (_name, input, context) => { asked.push([input.command, context.decisionReasonType]); return { behavior: 'allow', updatedInput: input }; } },
      message => { for (const block of Array.isArray(message.message?.content) ? message.message.content : []) if (block.type === 'tool_result') results.push(block.content); },
      { owner: 'dispatch', allow: ['**'] });
    assert.deepEqual(results.slice(0, 4), ['here\nend', '(Bash completed with no output)', 'sub', 'ask']);
    assert.match(results[4], /command whoami has been denied/);
    assert.deepEqual(asked, [['printf ask', 'rule']]);
    assert.match(bashTool.input_schema.properties.timeout.description, /max 300000 /);
  });
