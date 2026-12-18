'use strict';
// A Codex role's saved finish_role ends the run at once: its end goes out without waiting for the turn's last reply, through the
// same settlement as any end, and the interrupted Codex is closed afterwards, before the helper returns.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');
const { run } = require('../integration/dispatch.cjs');

const peer = path.join(__dirname, 'fixtures/codex-app-server.cjs');
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^AGENTRIX_/i.test(name)));

// The synthetic Codex holds its turn open (mode hold) until it is interrupted. When its first turn starts, the test plays the
// role: it calls the run's own result server with finish_role, then Codex reports that call as completed, inside `report` when
// given. A later turn of the same Codex answers and completes at once, as a real one would.
function holdingCodex(cwd, order, handback, { report = send => send(), turns = [] } = {}) {
  const source = require('node:fs').readFileSync(peer, 'utf8');
  const child = Object.assign(new EventEmitter(), { pid: 2147483647, exitCode: null, remote: true,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  child.kill = () => {
    if (child.exitCode !== null) return;
    order.push('closed');
    child.exitCode = 0; child.stdout.end(); child.stderr.end(); child.emit('exit', 0); child.emit('close', 0);
  };
  const toPeer = new PassThrough(), fromPeer = new PassThrough();
  let server = null, buffered = '';
  child.stdin.on('data', chunk => {
    buffered += chunk;
    for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
      const line = buffered.slice(0, at); buffered = buffered.slice(at + 1);
      const request = JSON.parse(line);
      if (['thread/start', 'thread/resume'].includes(request.method)) server = request.params?.config?.mcp_servers?.agentrix_role ?? server;
      if (request.method) order.push(request.method);
      // The start's capability probe sends a turn/start without a thread; only the role's own turns are kept.
      if (request.method === 'turn/start' && request.params?.threadId) turns.push(request.params.input.map(item => item.text).join('\n'));
      toPeer.write(line + '\n');
    }
  });
  fromPeer.on('data', chunk => {
    child.stdout.write(chunk);
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const message = JSON.parse(line);
      if (message.method === 'turn/completed') child.emit('turn-completed');
      if (message.method !== 'turn/started' || !server) continue;
      const { threadId, turn } = message.params;
      if (turn.id !== 'turn-1') {
        const answer = { type: 'agentMessage', id: 'later', text: 'Later turn done', phase: 'final_answer' };
        child.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId, turnId: turn.id, item: answer } }) + '\n');
        child.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId, turn: { id: turn.id, status: 'completed' } } }) + '\n');
        continue;
      }
      const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'finish_role', arguments: { answer: handback, deadEnds: [], risks: [] } } };
      const reply = JSON.parse(execFileSync(server.command, server.args, { input: JSON.stringify(request) + '\n', encoding: 'utf8',
        env: { ...cleanEnv(), ...server.env } }));
      assert.equal(JSON.parse(reply.result.content[0].text).saved, true);
      const item = { type: 'mcpToolCall', id: 'finish', server: 'agentrix_role', tool: 'finish_role', status: 'completed',
        result: { content: [{ type: 'text', text: 'saved' }] } };
      void report(() => child.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId, turnId: turn.id, item } }) + '\n'), child);
    }
  });
  runInNewContext(source, { require: createRequire(peer), setTimeout, clearTimeout, process: {
    argv: ['node', peer, 'app-server'], env: { SYNTHETIC_CODEX_MODE: 'hold' }, cwd: () => cwd,
    stdin: toPeer, stdout: fromPeer, stderr: child.stderr, exit: child.kill,
  } });
  return child;
}

test('a Codex role ends as soon as its finish_role is saved: the end comes first, then its turn is interrupted and Codex closed', async t => {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-codex-handback-')));
  t.after(() => fs.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const brief = path.join(cwd, 'brief.md'), out = path.join(cwd, 'answer.md'), order = [];
  await fs.writeFile(brief, 'Synthetic role task');
  let stdout = '';
  const code = await run(['codex', '--role', 'review', '--title', 'Early handback', '--model', 'gpt-6.1-sol', '--effort', 'high',
    '--cwd', cwd, '--brief', brief, '--out', out, '--read-only'], {
    env: { ...cleanEnv(), CODEX_HOME: cwd }, resolveExecutable: (_agent, args) => ({ file: 'synthetic-cli', args }),
    stdout: { write: value => { stdout += value; if (/\[dispatch\] ended /.test(value)) order.push('ended'); } },
    launch: () => holdingCodex(cwd, order, 'Handed back early.'),
  });
  assert.equal(code, 0, stdout);
  assert.match(stdout, /\[dispatch\] ended .* exit 0 reason exit/);
  assert.equal(await fs.readFile(out, 'utf8'), 'Handed back early.');
  assert.ok(order.includes('turn/interrupt'), order.join(' '));
  assert.ok(order.indexOf('ended') >= 0 && order.indexOf('ended') < order.indexOf('closed'), order.join(' '));
});

test('an owner message that comes after a Codex role handed back early resumes the role instead of hanging on a turn nobody awaits',
  { timeout: 60_000 }, async t => {
    const { projectTeam } = require('../electron/features/team/team.cjs');
    const { randomUUID } = require('node:crypto');
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-codex-handback-owner-')));
    t.after(() => fs.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    // A Git folder gives the run its team, whose inbox carries the owner's message.
    execFileSync('git', ['init', '-q', cwd], { windowsHide: true });
    const brief = path.join(cwd, '.git', 'brief.md'), out = path.join(cwd, '.git', 'answer.md'), order = [], turns = [];
    await fs.writeFile(brief, 'Synthetic role task');
    const text = 'Owner note after the handback';
    // The first Codex reports its finish_role while the test holds the team's lock, so no inbox read happens until the helper has
    // interrupted the turn and seen it end: the owner's message is then the first thing the helper reads, with Codex idle.
    const report = async (send, child) => {
      const team = projectTeam(cwd);
      await team.locked(async () => {
        const ended = new Promise(resolve => child.once('turn-completed', resolve));
        send();
        await ended;
      });
      await team.queueControl(team.live().find(entry => entry.controls).id, { id: randomUUID(), at: Date.now(), text });
    };
    let stdout = '', launches = 0;
    const code = await run(['codex', '--role', 'review', '--title', 'Early handback', '--model', 'gpt-6.1-sol', '--effort', 'high',
      '--cwd', cwd, '--brief', brief, '--out', out, '--read-only'], {
      env: { ...cleanEnv(), CODEX_HOME: cwd }, resolveExecutable: (_agent, args) => ({ file: 'synthetic-cli', args }),
      stdout: { write: value => { stdout += value; } },
      launch: () => holdingCodex(cwd, order, 'Handed back again.', { turns, ...(launches++ === 0 && { report }) }),
    });
    assert.equal(code, 0, stdout);
    assert.match(stdout, /\[dispatch\] ended .* exit 0 reason exit/);
    assert.equal(launches, 2, order.join(' '));
    assert.equal(turns.length, 2, turns.join('\n---\n'));
    assert.match(turns[1], new RegExp(text));
    assert.equal(await fs.readFile(out, 'utf8'), 'Handed back again.');
  });
