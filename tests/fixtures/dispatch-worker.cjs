// A real child process standing in for either CLI. All input/output stays in the test's temporary directory.
const fs = require('node:fs');
const path = require('node:path');
// Stand-in contract (tests/fake-cli-contract.test.cjs): AGENTRIX_STAND_IN_ECHO names the file that gets the arguments, --settings and hooks it was given.
if (process.env.AGENTRIX_STAND_IN_ECHO) require('./stand-in-echo.cjs')();
const { setTimeout: delay } = require('node:timers/promises');

async function waitForRelease(file) {
  for (const end = Date.now() + 60000; file && !fs.existsSync(file) && Date.now() < end;) await delay(10);
}

async function main() {
  // A version probe is not a worker run: the version alone, no fixture read, no capture.
  if (process.argv[2] === '--version') return void process.stdout.write('codex-cli 0.166.0\n');
  const fixture = JSON.parse(fs.readFileSync(process.env.DISPATCH_FIXTURE, 'utf8'));
  const [first, setting, command] = process.argv.slice(2, 5);
  if (first === 'app-server' || first === '-c' && setting === 'cli_auth_credentials_store="file"' && command === 'app-server') return appServer(fixture);
  let brief = '';
  for await (const chunk of process.stdin) brief += chunk;
  fs.writeFileSync(process.env.DISPATCH_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), brief, pid: process.pid }));
  for (const entry of fixture.lines || []) {
    if (entry.delay) await delay(entry.delay);
    // When a record was written, for tests that time how soon the helper reads it.
    if (entry.mark) { fs.writeFileSync(entry.mark, String(Date.now())); continue; }
    // A worker editing its project: the scope check compares these with --allow.
    if (entry.write) { fs.mkdirSync(path.dirname(path.resolve(entry.write)), { recursive: true }); fs.writeFileSync(path.resolve(entry.write), entry.text || ''); continue; }
    if (entry.rollout || entry.rolloutRaw) {
      const folder = path.join(process.env.CODEX_HOME, 'sessions/2026/01/01');
      fs.mkdirSync(folder, { recursive: true });
      fs.appendFileSync(path.join(folder, `rollout-fixture-${entry.rolloutSession || fixture.sessionId}.jsonl`),
        entry.rolloutRaw || JSON.stringify(entry.rollout) + '\n');
      continue;
    }
    const stream = entry.stderr ? process.stderr : process.stdout;
    stream.write(typeof entry.raw === 'string' ? entry.raw : JSON.stringify(entry.record) + '\n');
  }
  // Stays until the test has seen the helper's start line (bounded, so a broken helper cannot hang the test run).
  await waitForRelease(fixture.release);
  if (fixture.hold) await delay(fixture.hold);
  if (fixture.holdStderr) {
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'],
      { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
    fs.writeFileSync(process.env.DISPATCH_CAPTURE + '.descendant', String(child.pid));
    child.unref();
  }
  process.exitCode = fixture.exitCode || 0;
}
function appServer(fixture) {
  const send = message => process.stdout.write(JSON.stringify(message) + '\n');
  const requests = [], replies = new Map(), threadId = fixture.sessionId, turnId = 'fixture-turn';
  const notify = (method, params) => send({ method, params: { threadId, ...params } });
  require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
    const request = JSON.parse(line), params = request.params || {};
    requests.push(request);
    if (!request.method) replies.get(request.id)?.();
    if (!request.method || request.id === undefined) return;
    if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(request.method) && !params.threadId)
      return send({ id: request.id, error: { code: -32600, message: 'Invalid request: missing field `threadId`' } });
    let result = {};
    if (request.method === 'initialize') result = { userAgent: 'codex/' + (fixture.version || '0.166.0') };
    if (request.method === 'windowsSandbox/readiness') result = { status: 'ready' };
    if (request.method === 'command/exec') result = { exitCode: 0, stdout: process.cwd() };
    // fixture.thread: what the response adds, such as the model the thread runs as.
    if (['thread/start', 'thread/resume'].includes(request.method)) result = { thread: { id: threadId, turns: [] }, cwd: process.cwd(),
      sandbox: { type: { 'read-only': 'readOnly', 'danger-full-access': 'dangerFullAccess' }[params.sandbox] || 'workspaceWrite' }, approvalPolicy: params.approvalPolicy || 'on-request', ...fixture.thread };
    if (request.method === 'turn/start') {
      const brief = params.input.filter(item => item.type === 'text').map(item => item.text).join('\n');
      const capture = () => fs.writeFileSync(process.env.DISPATCH_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), brief, pid: process.pid, requests }));
      capture();
      let replied = false, failed = null;
      const begin = () => {
        if (replied) return;
        replied = true; send({ id: request.id, result: { turn: { id: turnId, status: 'inProgress' } } });
        notify('turn/started', { turn: { id: turnId } });
      };
      for (const entry of fixture.lines || []) {
        if (entry.delay) await delay(entry.delay);
        if (entry.mark) { fs.writeFileSync(entry.mark, String(Date.now())); continue; }
        // The turn starts before its session file says anything, as app-server's own turn/started can.
        if (entry.turnStarted) { begin(); continue; }
        if (entry.waitForStart) { await waitForRelease(fixture.release); continue; }
        if (entry.notify) { notify(entry.notify.method, { turnId, ...entry.notify.params }); continue; }
        if (entry.write) { fs.mkdirSync(path.dirname(path.resolve(entry.write)), { recursive: true }); fs.writeFileSync(path.resolve(entry.write), entry.text || ''); continue; }
        // The worker's own request (a question, a form, an approval): it waits for the reply, which joins the captured requests.
        if (entry.request) {
          const id = `request-${replies.size}`, answered = new Promise(resolve => replies.set(id, resolve));
          send({ id, method: entry.request.method, params: { threadId, turnId, ...entry.request.params } });
          await answered; capture();
          continue;
        }
        if (entry.rollout || entry.rolloutRaw) {
          const folder = path.join(process.env.CODEX_HOME, 'sessions/2026/01/01'); fs.mkdirSync(folder, { recursive: true });
          fs.appendFileSync(path.join(folder, `rollout-fixture-${entry.rolloutSession || threadId}.jsonl`), entry.rolloutRaw || JSON.stringify(entry.rollout) + '\n');
          if (entry.rollout?.type === 'turn_context') begin();
          continue;
        }
        if (entry.stderr) process.stderr.write(entry.raw || JSON.stringify(entry.record) + '\n');
        if (entry.record?.type === 'turn.failed') failed = entry.record.error;
      }
      await waitForRelease(fixture.release);
      if (fixture.hold) await delay(fixture.hold);
      if (!replied) return process.exit(fixture.exitCode || 0);
      const out = fixture.lines.findLast(entry => entry.write && entry.write.endsWith('.md'));
      if (out) notify('item/completed', { turnId, item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: out.text } });
      notify('turn/completed', { turn: { id: turnId, status: failed || fixture.exitCode ? 'failed' : 'completed',
        ...(failed || fixture.exitCode ? { error: { codexErrorInfo: failed?.message.includes('capacity') ? 'serverOverloaded' : 'internalServerError' } } : {}) } });
      return;
    }
    if (request.method === 'thread/turns/list') result = { data: [], nextCursor: null };
    if (request.method === 'skills/list') result = { data: [] };
    send({ id: request.id, result });
  });
}
main().catch(error => { process.stderr.write(String(error)); process.exitCode = 1; });
