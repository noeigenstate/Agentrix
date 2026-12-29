const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { run, argumentsOf, briefOf, openDispatchMemory } = require('../integration/dispatch.cjs');
const { reportRules, ROLE_ANSWER_RULE, roleDefinitionText } = require('../electron/features/agents/role-definition.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { RunInbox } = require('../electron/features/team/inbox.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { createEventServer } = require('../electron/events.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  const end = Date.now() + 15000 * Math.max(1, Number(process.env.AGENTRIX_TEST_TIMEOUT_SCALE) || 1);
  while (!predicate()) { if (Date.now() > end) throw new Error('Timed out waiting for synthetic intervention worker'); await pause(20); }
}

const fakeWorker = `
const fs = require('node:fs'), path = require('node:path'), {spawn, execFileSync} = require('node:child_process');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const fixture = JSON.parse(fs.readFileSync(process.env.OWNER_FIXTURE, 'utf8'));
  let turnRequest, threadRequest;
  const rpc = message => process.stdout.write(JSON.stringify(message) + '\\n');
  const brief = await new Promise(resolve => require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const request=JSON.parse(line), p=request.params||{};
    if (request.id === undefined) return;
    if (['thread/resume','turn/start','turn/steer','turn/interrupt'].includes(request.method) && !p.threadId) return rpc({id:request.id,error:{code:-32600,message:'Invalid request: missing field \`threadId\`'}});
    fs.appendFileSync(path.join(fixture.root, 'rpc-methods'), request.method + '\\n');
    if (request.method === 'turn/start') {turnRequest=request; resolve(p.input.map(x=>x.text||'').join('\\n'));return;}
    if (request.method === 'turn/steer') {
      // Renamed into place, so the test never reads half of it.
      fs.writeFileSync(path.join(fixture.root, 'steer.tmp'), JSON.stringify(p.input));
      fs.renameSync(path.join(fixture.root, 'steer.tmp'), path.join(fixture.root, 'steer.json'));
      if (fixture.steers) return rpc({id:request.id,result:{turnId:'fixture-turn'}});
      return rpc({id:request.id,error:{code:-32602,message:'Turn ended'}});
    }
    if (request.method === 'turn/interrupt') rpc({method:'turn/completed',params:{threadId:fixture.session,turn:{id:'fixture-turn',status:'interrupted'}}});
    let result={};
    if(request.method==='initialize')result={userAgent:'codex/0.166.0'};
    if(request.method==='windowsSandbox/readiness')result={status:'ready'};
    if(request.method==='command/exec')result={exitCode:0,stdout:request.params.cwd};
    if(['thread/start','thread/resume'].includes(request.method)){
      threadRequest=request;
      const id=fixture.badSession&&fs.existsSync(path.join(fixture.root,'count'))?fixture.otherSession:p.threadId||fixture.session;
      const types={'read-only':'readOnly','danger-full-access':'dangerFullAccess'};
      result={thread:{id,turns:[]},cwd:process.cwd(),approvalPolicy:p.approvalPolicy,sandbox:{type:types[p.sandbox]||'workspaceWrite'}};
    }
    rpc({id:request.id,result});
  }));
  const countFile = path.join(fixture.root, 'count');
  const round = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0) + 1;
  fs.writeFileSync(countFile, String(round));
  fs.appendFileSync(path.join(fixture.root, 'captures'), JSON.stringify({ round, args: process.argv.slice(2), brief, pid: process.pid, threadRequest,
    input: turnRequest?.params.input }) + '\\n');
  const id = round > 1 && fixture.badSession ? fixture.otherSession : fixture.session;
  const directory = path.join(process.env.CODEX_HOME, 'sessions/2026/01/01'); fs.mkdirSync(directory, {recursive:true});
  const records = structuredClone(fixture.rollout);
  for (const record of records) {
    if (record.type === 'session_meta') record.payload.id = id;
    if (record.timestamp) record.timestamp = new Date(Date.parse(record.timestamp) + (round - 1) * 60000).toISOString();
    const payload = record.payload || {};
    if (payload.item?.completed_at_ms) payload.item.completed_at_ms += (round - 1) * 60000;
    for (const usage of [payload.info?.total_token_usage, payload.thread_token_usage]) if (usage) usage.output_tokens += (round - 1) * 150;
  }
  fs.appendFileSync(path.join(directory, 'rollout-fixture-' + id + '.jsonl'), records.filter(record => round === 1 || record.type !== 'session_meta').map(record => JSON.stringify(record) + '\\n').join(''));
  rpc({id:turnRequest.id,result:{turn:{id:'fixture-turn',status:'inProgress'}}});
  rpc({method:'turn/started',params:{threadId:id,turn:{id:'fixture-turn'}}});
  if (round === 1 && fixture.descendant) {
    const descendant = spawn(process.execPath, ['-e', "const fs=require('node:fs');process.on('SIGTERM',()=>{});setInterval(()=>fs.writeFileSync(process.argv[1],String(Date.now())),30)", path.join(fixture.root,'heartbeat')], {stdio:'ignore',windowsHide:true});
    fs.writeFileSync(path.join(fixture.root,'descendant'), String(descendant.pid));
  }
  for (const end = Date.now() + 15000; !fs.existsSync(path.join(fixture.root, 'release-' + round)) && Date.now() < end;) await pause(20);
  if (round === 1 && fixture.outsideScope) fs.writeFileSync('outside.txt', 'Synthetic unauthorized change');
  if (fixture.handBack) {
    const server = threadRequest.params.config.mcp_servers.agentrix_role;
    execFileSync(server.command, server.args, { env: { ...process.env, ...server.env }, windowsHide: true, input: JSON.stringify({ jsonrpc: '2.0', id: 1,
      method: 'tools/call', params: { name: 'finish_role', arguments: { answer: 'Handed back.', deadEnds: [], risks: [] } } }) + '\\n' });
  }
  rpc({method:'item/completed',params:{threadId:id,turnId:'fixture-turn',item:{id:'input',type:'userMessage',clientId:turnRequest.params.clientUserMessageId,content:turnRequest.params.input}}});
  rpc({method:'item/completed',params:{threadId:id,turnId:'fixture-turn',item:{id:'answer',type:'agentMessage',text:'done '+round,phase:'final_answer'}}});
  fs.writeFileSync(path.join(fixture.root, 'completed-' + round), 'done ' + round);
  rpc({method:'turn/completed',params:{threadId:id,turn:{id:'fixture-turn',status:'completed'}}});
})().catch(error => {process.stderr.write(String(error));process.exitCode=1;});
`;

async function fixture(t, { descendant = false, badSession = false, outsideScope = false, readOnly = false, closeWithSignal = false,
  handBack = false, steers = false, briefText = 'Original synthetic scope.' } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-owner-dispatch-'))), main = path.join(root, 'repo');
  fs.mkdirSync(path.join(main, 'src'), { recursive: true }); fs.writeFileSync(path.join(main, '.gitignore'), '.dispatch/\n'); fs.writeFileSync(path.join(main, 'src/a.js'), 'base');
  const git = args => execFileSync('git', args, { cwd: main, stdio: 'ignore', windowsHide: true });
  git(['init', '-q']); git(['add', '-A']); git(['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'base']);
  const repo = outsideScope ? path.join(root, 'exclusive') : main;
  if (outsideScope) git(['worktree', 'add', '-qb', 'fixture-role', repo]);
  // As in main: the helper's events reach the terminal's calls, which keep its receipts as run facts (no project record here).
  const facts = createRunFacts({ projectOf: () => null,
    memory: { record() {}, recordControlFact: () => true, openProjectMemory: async () => ({ available: false }) } });
  const calls = new AgentCalls({ terminalId: 'terminal', local: false, facts }); t.after(() => calls.dispose());
  const team = projectTeam(repo, true), events = [], server = await createEventServer(event => { events.push(event); calls.dispatch(event); });
  const worker = path.join(root, 'worker.cjs'), brief = path.join(root, 'brief.md'), out = path.join(repo, '.dispatch/answer.md');
  fs.mkdirSync(path.dirname(out)); fs.writeFileSync(worker, fakeWorker); fs.writeFileSync(brief, briefText);
  const session = randomUUID(), config = path.join(root, 'fixture.json'), bootstrap = path.join(root, 'bootstrap.json');
  fs.writeFileSync(config, JSON.stringify({ root, session, otherSession: randomUUID(), descendant, badSession, outsideScope, handBack, steers,
    rollout: fs.readFileSync(path.join(__dirname, 'fixtures/codex-dispatch-rollout.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) }));
  fs.writeFileSync(bootstrap, JSON.stringify({pipeName:server.address,projectId:'synthetic-terminal',sessionKey:'synthetic-owner-fixture'}));
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const env = { ...dispatchEnvironment(), HOME: home, USERPROFILE: home, APPDATA: home, CODEX_HOME: path.join(home, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap, OWNER_FIXTURE: config };
  const args = ['codex', '--role', 'exec', '--title', 'Synthetic worker', '--model', 'gpt-6.1-sol', '--effort', 'max',
    '--cwd', repo, '--brief', brief, '--out', out, '--allow', 'src/**', '--fast', ...(readOnly ? ['--read-only'] : [])];
  let stdout = '', finished = false;
  const children = [];
  const completedAtExit = [];
  const result = run(args, { env, rateInterval: 30, stdout: { write: text => { stdout += text; } },
    resolveExecutable: (_, argv) => ({ file: process.execPath, args: [worker, ...argv] }),
    launch: (file, argv, options) => {
      const child = spawn(file, argv, options); children.push(child);
      child.once('exit', () => completedAtExit.push(fs.existsSync(path.join(root, 'completed-1'))));
      if (closeWithSignal) {
        // Legacy signal-on-EOF fallback. Local close now stops the tree before
        // ending stdin, so Windows taskkill records an exit code instead.
        const end = child.stdin.end.bind(child.stdin);
        child.stdin.end = (...args) => { child.kill('SIGKILL'); return end(...args); };
      }
      return child;
    },
  }).finally(() => { finished = true; });
  const release = round => fs.writeFileSync(path.join(root, 'release-' + round), '');
  t.after(async () => {
    if (!finished) {
      for (const entry of team.live()) if (entry.controls && !entry.closing) {
        await team.queueControl(entry.id, { id: randomUUID(), type: 'stop', at: Date.now(), noResume: true }).catch(() => {});
      }
      for (let round = 1; round <= 10; round++) release(round);
    }
    await result; server.close(); fs.rmSync(root, { recursive: true, force: true });
  });
  await until(() => stdout.includes('[dispatch] started '));
  const id = /\[dispatch\] started ([\w-]+)/.exec(stdout)[1], notifications = [];
  const target = { terminalId:'terminal',callId:'dispatch:'+id,route:'dispatch',runId:id,cwd:repo,projectPath:repo,title:'Synthetic worker',parentSessionId:'planner',confirmed:true,done:false,local:true };
  const api = createInterventions({resolve:()=>target,facts,sendParentPrompt:(_,text)=>{notifications.push(text);}});
  const captures = () => fs.existsSync(path.join(root, 'captures')) ? fs.readFileSync(path.join(root, 'captures'), 'utf8').split('\n').slice(0, -1).map(JSON.parse) : [];
  return { root, repo, team, id, api, facts, target, notifications, result, events, children, completedAtExit, release, captures, stdout: () => stdout, out, session };
}

test('a running Codex role takes the room image in steer and retains it when the turn has just ended', async t => {
  const f = await fixture(t);
  const role = { id: 'review', agent: 'codex' }, image = 'data:image/png;base64,AQID';
  const api = createRoomSend({ scope: () => ({ project: { id: 'p' }, roles: [role], conductor: true,
    runs: [{ id: f.id, seat: role.id, agent: role.agent, state: 'running' }] }), record: () => true, intervene: f.api.interveneRoom });
  await api.send('p', 'terminal', { text: '检查截图', targets: [{ seat: role.id }], images: [image] });
  const capture = path.join(f.root, 'steer.json');
  await until(() => fs.existsSync(capture));
  const steer = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.match(steer[0].text, /检查截图/);
  assert.deepEqual(steer.slice(1), [{ type: 'image', url: image }]);
  f.release(1);
  await until(() => f.captures().length === 2);
  assert.deepEqual(f.captures()[1].input.slice(1), steer.slice(1));
  f.release(2);
  assert.equal(await f.result, 0);
});

test('default send leaves the child running and joins ordered messages in same-session resumes', async t => {
  const f = await fixture(t, { readOnly: true });
  const firstPid = f.captures()[0].pid;
  await f.api.interveneAgent('terminal', f.target.callId, 'First change.');
  await f.api.interveneAgent('terminal', f.target.callId, '第二条\nKeep the scope.');
  await until(() => f.stdout().includes('Keep the scope.'));
  assert.equal(f.children[0].exitCode, null); assert.equal(f.captures().length, 1);
  assert.equal(f.captures()[0].pid, firstPid);
  f.release(1); await until(() => f.captures().length === 2);
  const resumed = f.captures()[1];
  assert.match(resumed.brief, /The owner says: First change\.[\s\S]*The owner says: 第二条\nKeep the scope\.[\s\S]*Go on with the current task\./);
  assert.match(resumed.brief, /src\/\*\*/);
  assert.deepEqual(resumed.args.slice(0, 3), ['app-server', '--listen', 'stdio://']);
  assert.equal(resumed.threadRequest.params.threadId, f.session); assert.equal(resumed.threadRequest.params.serviceTier, 'fast'); assert.equal(resumed.threadRequest.params.config.model_reasoning_effort, 'max');
  await f.api.interveneAgent('terminal', f.target.callId, 'During the resumed run.');
  assert.equal(f.children[1].exitCode, null);
  f.release(2); await until(() => f.captures().length === 3); f.release(3);
  assert.equal(await f.result, 0);
  await until(() => f.events.some(event => event.type === 'dispatch-end'));
  assert.equal(f.events.filter(event => event.type === 'dispatch-start').length, 1);
  assert.equal(f.events.filter(event => event.type === 'dispatch-end').length, 1);
  const end = f.events.at(-1);
  assert.equal(end.outputTokens, 450); assert.equal(end.activeMs, 12000);
  const rates = f.events.filter(event => event.type === 'dispatch-rate');
  assert.ok(rates.length >= 2);
  for (let index = 1; index < rates.length; index++) {
    assert.ok(rates[index].outputTokens >= rates[index - 1].outputTokens);
    assert.ok(rates[index].activeMs >= rates[index - 1].activeMs);
  }
  assert.equal(fs.existsSync(f.team.journal), false, 'no journal.jsonl is written or needed');
  assert.equal((await f.facts.read('terminal', f.repo, { runId: f.id, types: ['intervention'] })).length, 3);
  const receipts = await f.api.receipts('terminal', f.target.callId);
  assert.equal(receipts.length, 3);
  assert.ok(receipts.every(value => value.status === 'consumed'), 'only a successful confirmed reply consumes the queued stdin brief');
  assert.match(f.stdout(), /owner intervened 3/); assert.equal(f.team.live().length, 0);
  assert.equal(fs.readFileSync(f.out, 'utf8'), 'done 3');
});

test('transient inbox polling errors leave the child running and retry the intervention without poisoning its result', async t => {
  const f = await fixture(t), take = RunInbox.prototype.take;
  let failures = 2;
  t.mock.method(RunInbox.prototype, 'take', function (finish) {
    if (this.id === f.id && failures) { failures--; throw Object.assign(new Error('synthetic transient inbox read'), { code: 'EIO' }); }
    return take.call(this, finish);
  });
  await f.api.interveneAgent('terminal', f.target.callId, 'Deliver after the transient read.');
  await until(() => failures === 0);
  assert.equal(f.children[0].exitCode, null); assert.equal(f.children[0].signalCode, null);
  assert.equal(f.captures().length, 1);
  await until(() => f.stdout().includes('Deliver after the transient read.'));
  f.release(1); await until(() => f.captures().length === 2);
  assert.match(f.captures()[1].brief, /Deliver after the transient read\./);
  f.release(2); assert.equal(await f.result, 0);
  assert.match(f.stdout(), /reason no-result/); assert.match(f.stdout(), /owner intervened 1/);
  assert.doesNotMatch(f.stdout(), /stop requested|reason error|owner stopped/);
});

test('a failed final empty check reports an error after completion and server shutdown without interruption or resume', async t => {
  for (const closeWithSignal of [false, true]) await t.test(closeWithSignal ? 'signal shutdown' : 'platform shutdown', async t => {
    const f = await fixture(t, { closeWithSignal }), take = RunInbox.prototype.take;
    let finalChecks = 0;
    t.mock.method(RunInbox.prototype, 'take', function (finish) {
      if (this.id === f.id && finish) {
        finalChecks++;
        assert.deepEqual(f.completedAtExit, [true], 'the completed turn must precede server exit and the final inbox check');
        throw new Error('synthetic final empty-check failure');
      }
      return take.call(this, finish);
    });
    assert.equal(f.children[0].exitCode, null); assert.equal(finalChecks, 0);
    assert.equal(fs.existsSync(path.join(f.root, 'completed-1')), false); f.release(1);
    assert.equal(await f.result, 1); assert.equal(finalChecks, 1);
    assert.notEqual(f.children[0].exitCode ?? f.children[0].signalCode, null, 'the persistent server must be reaped after its completed turn');
    if (closeWithSignal) {
      if (process.platform === 'win32') {
        assert.equal(f.children[0].exitCode, 1);
        assert.equal(f.children[0].signalCode, null);
      } else assert.equal(f.children[0].signalCode, 'SIGKILL');
    }
    assert.deepEqual(f.completedAtExit, [true]);
    assert.equal(fs.readFileSync(path.join(f.root, 'rpc-methods'), 'utf8').split('\n').includes('turn/interrupt'), false);
    assert.equal(f.captures().length, 1); assert.match(f.stdout(), /reason error/);
    assert.equal(fs.readFileSync(path.join(f.root, 'completed-1'), 'utf8'), 'done 1');
    assert.doesNotMatch(f.stdout(), /stop requested|owner stopped/);
  });
});

test('explicit stop terminates the old process tree before resuming queued work', async t => {
  const f = await fixture(t, { descendant: true });
  await until(() => fs.existsSync(path.join(f.root, 'heartbeat')));
  await f.api.interveneAgent('terminal', f.target.callId, 'Change the conflicting approach.');
  await f.api.stopAgent('terminal', f.target.callId);
  await until(() => f.captures().length === 2);
  // A signal-terminated POSIX child has signalCode set and exitCode null.
  assert.notEqual(f.children[0].exitCode ?? f.children[0].signalCode, null, 'old worker must exit before resume');
  const beat = fs.readFileSync(path.join(f.root, 'heartbeat'), 'utf8'); await pause(150);
  assert.equal(fs.readFileSync(path.join(f.root, 'heartbeat'), 'utf8'), beat, 'old descendant cannot keep working after resume');
  f.release(2); assert.equal(await f.result, 0);
  assert.match(f.stdout(), /owner intervened 1 · owner stopped 1/);
  assert.equal((await f.facts.read('terminal', f.repo, { runId: f.id, types: ['stop'] })).length, 1);
});

test('stop CLI accepts reason and no-resume, never launches a worker itself, and refuses ended runs', async t => {
  const f = await fixture(t);
  await f.api.interveneAgent('terminal', f.target.callId, 'This stays pending after no-resume.');
  let stdout = '';
  const code = await run(['stop', f.id, '--cwd', f.repo, '--reason', 'Explicit owner cancellation', '--no-resume'],
    { stdout: {write:text=>{stdout+=text;}}, launch: () => assert.fail('stop launched a worker') });
  assert.equal(code, 0); assert.match(stdout, /stop queued/);
  assert.notEqual(await f.result, 0); assert.equal(f.captures().length, 1);
  assert.match(f.stdout(), /no resume/); assert.match(f.stdout(), /reason killed/);
  const memory = openDispatchMemory(f.repo, { readOnly: true });
  try {
    assert.equal(memory.available, true);
    const [stop] = memory.reader.listRunFacts({ runId: f.id, types: ['stop'] });
    assert.equal(stop.noResume, true); assert.equal(stop.reason, 'Explicit owner cancellation');
  } finally { memory.close(); }
  assert.equal(await run(['stop', f.id, '--cwd', f.repo], {stdout:{write(){}},launch:()=>assert.fail('ended stop launched')}), 1);
  for (const suffix of [['--unknown'], ['--reason'], ['--reason',' '], ['--no-resume','--no-resume']]) assert.throws(() => argumentsOf(['stop', f.id, ...suffix]));
  assert.throws(() => argumentsOf(['stop', '../outside']));
});

for (const [when, { message, steers, midTurn, reason }] of Object.entries({
  'right after the answer is written ends as exit 0': { reason: 'exit' },
  'in the middle of the turn ends as killed, not 0': { midTurn: true, reason: 'killed' },
  'with a message still queued ends as killed, not 0': { message: true, reason: 'killed' },
  'with a message delivered but not read ends as killed, not 0': { message: true, steers: true, reason: 'killed' },
})) test(`a stop ${when}`, async t => {
  const f = await fixture(t, { handBack: true, steers }), write = fs.writeFileSync;
  await until(() => f.captures().length === 1);
  if (message) {
    await f.api.interveneAgent('terminal', f.target.callId, 'One more thing.');
    await until(() => steers ? f.events.some(event => event.type === 'dispatch-receipt' && event.status === 'delivered') : f.stdout().includes('One more thing.'));
  }
  let stopped = false;
  const stop = () => { stopped = true; process.emit('SIGTERM'); };
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => { write(file, ...rest); if (file === f.out && !stopped) stop(); });
  if (midTurn) stop(); else f.release(1);
  const code = await f.result;
  assert.equal(stopped, true); assert.equal(f.captures().length, 1);
  assert.equal(code === 0, reason === 'exit', f.stdout());
  assert.ok(f.stdout().includes(` · exit ${code} reason ${reason}`), f.stdout());
  await until(() => f.events.some(event => event.type === 'dispatch-end'));
  const end = f.events.find(event => event.type === 'dispatch-end'), memory = openDispatchMemory(f.repo, { readOnly: true });
  try {
    const saved = memory.reader.getEntry({ entity_type: 'run', entity_id: f.id }).data;
    assert.deepEqual([[end.reason, end.exitCode], [saved.end_reason, saved.exit_code]], [[reason, code], [reason, code]]);
  } finally { memory.close(); }
});

test('a stop whose processes could not be ended is killed, not 0, and says why, though the CLI then exits with 0', { skip: process.platform !== 'win32' }, async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-stop-failed-')), brief = path.join(cwd, 'brief.md'), frames = [];
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(brief, 'Synthetic role task');
  const code = await run(['claude', '--role', 'review', '--title', 'Stop fixture', '--model', 'claude-sonnet-5-5', '--effort', 'high',
    '--cwd', cwd, '--brief', brief, '--out', path.join(cwd, 'answer.md'), '--permission', 'plan'], {
    env: dispatchEnvironment(), resolveExecutable: () => ({ file: 'synthetic-cli', args: [] }), labMeter: async frame => { frames.push(frame); return true; },
    stdout: { write: line => { if (line.startsWith('[dispatch] started ')) process.emit('SIGTERM'); } },
    launchTreeStop: () => { const killer = new EventEmitter(); queueMicrotask(() => killer.emit('error', new Error('Synthetic access denied'))); return killer; },
    launch: () => {
      const child = Object.assign(new EventEmitter(), { pid: 2147483647, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      child.stdin.once('finish', () => child.stdout.write(fs.readFileSync(path.join(__dirname, 'fixtures/claude-dispatch-stream.jsonl'))));
      child.kill = () => queueMicrotask(() => { child.emit('exit', 0); child.stdout.end(); child.stderr.end(); child.emit('close', 0); });
      return child;
    },
  });
  const end = frames.find(frame => frame.type === 'dispatch-end');
  assert.deepEqual([code, end.exitCode, end.reason, end.treeStopFailure], [1, 1, 'killed', 'Synthetic access denied']);
});

test('scope violations stop queued continuation and a resumed session mismatch fails visibly', async t => {
  const scoped = await fixture(t, { outsideScope: true });
  await scoped.api.interveneAgent('terminal', scoped.target.callId, 'Continue only within scope.');
  scoped.release(1); await scoped.result;
  assert.equal(scoped.captures().length, 1); assert.match(scoped.stdout(), /OUT OF SCOPE: outside.txt/);
  const mismatch = await fixture(t, { badSession: true });
  await mismatch.api.interveneAgent('terminal', mismatch.target.callId, 'Continue the same session.');
  mismatch.release(1);
  assert.notEqual(await mismatch.result, 0); assert.match(mismatch.stdout(), /reason error/);
  assert.match(mismatch.stdout(), /thread_resume/); assert.equal(mismatch.captures().length, 1, 'a mismatched resume fails before input');
  await until(() => mismatch.events.some(event => event.type === 'dispatch-end'));
  const ends = mismatch.events.filter(event => event.type === 'dispatch-end' && event.id === mismatch.id);
  assert.deepEqual(ends.map(event => event.reason), ['error']);
  const memory = openDispatchMemory(mismatch.repo, { readOnly: true });
  try {
    const saved = memory.reader.getEntry({ entity_type: 'run', entity_id: mismatch.id }).data;
    assert.equal(saved.provider_session_id, mismatch.session);
    assert.equal(saved.end_reason, 'error');
  } finally { memory.close(); }
});

test('owner interjection wrappers do not decide reply-rule language; only the task and owner words do', async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-lang-wrap-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const wrappedZh = briefOf({ cwd, agent: 'codex', allow: [] },
    Buffer.from('The owner says: 改一下 src/app/main.ts\n\nGo on with the current task.')).toString('utf8');
  assert.ok(wrappedZh.includes(reportRules('zh')) && !wrappedZh.includes(ROLE_ANSWER_RULE.en));

  const zhCard = roleDefinitionText({ name: '后端', definition: { description: '实现服务端接口。', access: 'read' } });
  const wrappedPath = briefOf({ cwd, agent: 'codex', allow: [], roleCard: zhCard },
    Buffer.from('The owner says: src/app/main.ts\n\nGo on with the current task.')).toString('utf8');
  assert.ok(wrappedPath.includes(reportRules('zh')) && !wrappedPath.includes(ROLE_ANSWER_RULE.en));

  const f = await fixture(t, { readOnly: true, briefText: '`npm test`' });
  await f.api.interveneAgent('terminal', f.target.callId, '改一下 src/app/main.ts');
  await until(() => f.stdout().includes('改一下 src/app/main.ts'));
  f.release(1);
  await until(() => f.captures().length === 2);
  const resumed = f.captures()[1];
  assert.match(resumed.brief, /The owner says: 改一下 src\/app\/main\.ts\n\nGo on with the current task\./);
  assert.ok(resumed.brief.includes(reportRules('zh')) && !resumed.brief.includes(ROLE_ANSWER_RULE.en));
  f.release(2);
  assert.equal(await f.result, 0);
});
