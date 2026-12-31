// One headless model call of scripts/discussion-check.mjs: Claude Code with -p, Codex with exec. The app starts both over protocols
// of its own, so bench/run.cjs has no such call to take over; the program is found, the usage counted and the process tree ended by
// the app's code, so tokens mean here what they mean in results.json.
const { spawn } = require('node:child_process');
const path = require('node:path');
const { workerOf, READ_ONLY_MODE } = require('../../electron/features/cli-adapters/workers.cjs');
const { stopProcess } = require('../../electron/features/codex-app-server/index.cjs');
const { createLocator } = require('../../electron/features/claude-runtime/locator.cjs');
const { createCodexLocator } = require('../../electron/features/codex-runtime/locator.cjs');

const ROOT = path.join(__dirname, '..', '..');
const READ_TOOLS = 'Read,Grep,Glob';
const UNREAD_USAGE = { inputTokens: null, cachedTokens: null, outputTokens: null };
// One locator each for the whole check: it runs a program's --version once.
const claudeLocator = createLocator(), codexLocator = createCodexLocator({ probe: (file, args, options, done) => done(null, '') });
const parsed = text => { try { return JSON.parse(text); } catch { return null; } };

// Claude Code's result counts per model, its own small helper model included, as the app's totals do.
const CLAUDE_USAGE = { input: 'inputTokens', cachedInput: 'cacheReadInputTokens', cacheWrite: 'cacheCreationInputTokens', output: 'outputTokens' };
function claudeTokens({ modelUsage }) {
  const models = Object.values(modelUsage ?? {});
  return Object.fromEntries(Object.entries(CLAUDE_USAGE).map(([name, field]) => [name, models.length ? models.reduce((sum, model) => sum + model[field], 0) : null]));
}

// Per CLI: where its program is, its arguments (the prompt comes on stdin), and what its output says: { answer, usage, error }.
const CLIS = {
  claude: {
    locate: async env => (await claudeLocator.locate({ env })).terminal?.file,
    // --restricted keeps the file tools inside the folder, --safe-mode leaves out this computer's CLAUDE.md, hooks and skills.
    args: ({ model, effort }, { schema, canRead }) => ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--model', model, '--effort', effort,
      '--restricted', '--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', READ_ONLY_MODE,
      '--tools', canRead ? READ_TOOLS : '', ...(canRead ? ['--allowedTools', READ_TOOLS] : [])],
    read(output) {
      const result = [parsed(output)].flat().findLast(record => record?.type === 'result');
      if (!result) return { usage: UNREAD_USAGE, error: null, answer: null };
      const error = result.is_error || result.subtype !== 'success' ? String(result.result || result.subtype) : null;
      return { usage: workerOf('claude').nativeUsage(claudeTokens(result)).usage, error, answer: result.structured_output ?? parsed(result.result) };
    },
  },
  codex: {
    locate: async env => (await codexLocator.locate({ env })).file,
    // Without the owner's configuration Windows has no sandbox set up, and the read-only one then runs no command at all.
    args: ({ model, effort }, { schemaFile, dir }) => ['exec', '--json', '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
      '--no-subagents', '--color', 'never', ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []),
      '--model', model, '--effort', effort, '--output-schema', schemaFile, '--cd', dir, '-'],
    read(output) {
      const lines = output.split('\n').filter(Boolean), records = lines.map(parsed).filter(Boolean);
      const failure = records.findLast(record => record.type === 'turn.failed' || record.type === 'error');
      const isDone = records.some(record => record.type === 'turn.completed');
      const usage = lines.flatMap(line => [...workerOf('codex').output(line)]).findLast(event => event.stdoutUsage)?.stdoutUsage;
      const message = records.findLast(record => record.type === 'item.completed' && record.item?.type === 'agent_message');
      return { usage: usage ?? UNREAD_USAGE, error: isDone ? null : String(failure?.error?.message ?? failure?.message ?? 'the turn did not complete'),
        answer: parsed(message?.item.text) };
    },
  },
};

// This computer's environment without what belongs to the session this tool was started from, or names the repository.
const SESSION = /^(AGENTRIX_|npm_|CLAUDECODE$|CLAUDE_CODE_(ENTRYPOINT|SESSION|SSE_PORT|EFFORT|CHILD)|INIT_CWD$|OLDPWD$|PWD$)/i;
const callEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !SESSION.test(name)));

const plain = text => text.replace(/\\+/g, '/').toLowerCase();
// Codex can read the whole disk. One that opened this repository may have seen the answers, so its answer does not count.
const sawRepository = output => plain(output).includes(plain(ROOT));

// The model calls of one check. Each has a time limit and ends with all its children; stop() ends those running and refuses later ones.
class Calls {
  #running = new Set();
  isStopped = false;

  constructor({ limitMs, locate = (cli, env) => CLIS[cli].locate(env).then(file => file && { file, prefix: [] }) }) {
    Object.assign(this, { limitMs, locate });
  }

  async stop() {
    this.isStopped = true;
    await Promise.all([...this.#running].map(end => end('stopped')));
  }

  // One call: { status: 'done', answer } or { status: 'failed', reason }, both with the time and the usage as far as it was reported.
  async run(entry, { dir, prompt, schema, schemaFile, canRead, isAnswer }) {
    const failed = (reason, more = {}) => ({ status: 'failed', reason: reason.replace(/\s+/g, ' ').trim(), ms: null, usage: UNREAD_USAGE, ...more });
    const env = callEnv(), program = await this.locate(entry.cli, env);
    if (this.isStopped) return failed('stopped');
    if (!program) return failed(`${entry.cli} was not found`);
    const args = [...program.prefix, ...CLIS[entry.cli].args(entry, { dir, schema, schemaFile, canRead })], started = performance.now();
    const { output, errors, code, reason } = await this.#ended(program.file, args, { cwd: dir, env }, prompt);
    const { answer, usage, error } = CLIS[entry.cli].read(output), measured = { ms: Math.round(performance.now() - started), usage };
    const why = reason ?? error ?? (code === 0 ? null : `exit ${code}: ${errors.trim().slice(-500)}`);
    if (why) return failed(why, measured);
    if (sawRepository(output)) return failed('it looked into this repository, where the answers are', measured);
    return isAnswer(answer) ? { status: 'done', answer, ...measured } : failed('the answer does not have the asked form', { ...measured, output: output.slice(-2000) });
  }

  #ended(file, args, options, prompt) {
    return new Promise(resolve => {
      const child = spawn(file, args, { ...options, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
      const got = { output: '', errors: '', code: null, reason: null };
      let timer = null;
      const finish = more => { clearTimeout(timer); this.#running.delete(end); resolve(Object.assign(got, more)); };
      const end = async reason => {
        got.reason ??= reason;
        await stopProcess(child, { onTreeStopFailure: error => { got.reason += `; its children may still run (${error.message})`; } })
          .catch(error => finish({ reason: `${got.reason}; process ${child.pid} may still run (${error.message})` }));
      };
      this.#running.add(end);
      timer = setTimeout(() => end(`over the time limit of ${this.limitMs / 60_000} minutes`), this.limitMs);
      child.stdout.setEncoding('utf8').on('data', chunk => { got.output += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { got.errors = (got.errors + chunk).slice(-8000); });
      child.on('error', error => finish({ reason: got.reason ?? `not started: ${error.message}` }));
      child.on('close', code => finish({ code }));
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
    });
  }
}

module.exports = { Calls, CLIS };
