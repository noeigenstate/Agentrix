// bench/run.cjs's mode two-lead and --probe without the app or a CLI: a stand-in for the window's bridge plays the two conversations.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { options: parsed } = require('../bench/run.cjs');
const { splitLead, ofPane, notTold, figures } = require('../bench/lib/two-lead.cjs');
const { loadQuestions, askNext, probeReport } = require('../bench/lib/probe.cjs');
const { recordLead, waitForEnd } = require('../bench/lib/watch.cjs');
const { leadUsage, usageReport } = require('../bench/lib/usage.cjs');

let cli, report;
before(async () => {
  [cli, report] = await Promise.all(['mode-speed-check.mjs', 'mode-speed-check-report.mjs']
    .map(name => import(pathToFileURL(path.join(__dirname, '..', 'scripts', name)).href)));
});

const LEAD = { agent: 'claude', model: 'claude-fable-5-2', effort: 'medium', fast: false };
const PROGRAM = { version: '1.0.0', path: 'a.exe', packaged: true };
const POSITIONS = { researcher: 'r', manager: 'm' };
const TASK = { starter: path.join(__dirname, '..', 'bench', 'tasks', '05', 'starter') };
const options = (...args) => parsed([...args, '--source-profile', 'real'], () => LEAD);

// The window: `at` moves the clock, `emit` is an event of a pane. page.evaluate gets the function's text alone, as the real one does.
function stand(t, { split = { ok: true }, panes = {}, seat = LEAD } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const listeners = [], sent = [], states = { r: 'idle', m: 'idle', ...panes }, project = { id: 'p', terminals: [{ id: 'm' }] };
  const agentrix = {
    getState: async () => ({ ok: true, value: { projects: [project] } }),
    refreshRouting: async () => ({ lead: 'research-lead', effective: { 'research-lead': seat } }),
    leadPositions: { split: async () => {
      if (split.ok && !project.positions) Object.assign(project, { positions: { ...POSITIONS }, terminals: [{ id: 'm' }, { id: 'r' }] });
      return split;
    } },
    nativeSession: { onEvent: listener => listeners.push(listener), snapshot: async id => ({ ok: true, value: { state: states[id], runtimeSessionId: 's-' + id } }),
      send: async (...args) => { sent.push(args); return { ok: true, value: { status: 'queued' } }; } },
  };
  const saved = globalThis.window;
  globalThis.window = { agentrix };
  t.after(() => { globalThis.window = saved; });
  const emit = (terminalId, type, payload = {}, itemId = null) => listeners.forEach(listener =>
    listener({ projectId: 'p', terminalId, type, payload, itemId, receivedAtMs: Date.now() }));
  // As the router tells it: the letter's id is in its item's alone.
  const letter = (from, kind, more = {}) => emit(from[0], 'item.upsert', { kind: 'letter', letter: { no: 1, from,
    to: from === 'manager' ? 'researcher' : 'manager', kind, title: '题目', text: '正文', task: 1, status: 'delivered', at: Date.now(), ...more } }, `letter:${from}${kind}${more.no ?? 1}`);
  return { page: { evaluate: async (run, arg) => new Function('return ' + run)()(arg) }, project, agentrix, sent, emit, letter,
    at: ms => t.mock.timers.setTime(ms), say: (pane, id, text) => emit(pane, 'item.delta', { channel: 'text', text }, id), rec: () => globalThis.window.agentrixBench };
}

test('two-lead and --probe are modes of their own on both command lines, and are refused where they mean nothing', () => {
  const two = options('05', 'two-lead'), probed = options('05', 'team', '--probe');
  assert.deepEqual([two.mode, two.conductor, two.twoLead, two.lead], ['two-lead', true, true, LEAD]);
  assert.deepEqual([probed.mode, probed.probe, options('05', 'two-lead', '--probe').mode], ['team-probe', true, 'two-lead-probe']);
  for (const args of [['solo', '--probe'], ['team', '--same-model', '--probe'], ['team', '--developers', '3', '--probe']]) {
    assert.throws(() => options('05', ...args), /--probe 只用于 team 和 two-lead/);
  }
  assert.throws(() => options('05', 'two-lead', '--same-model'), /--same-model 只用于 team/);
  assert.throws(() => options('05', 'two-lead', '--solo-agent', 'codex'), /只用于 solo/);
  assert.deepEqual(cli.options(['05', '--mode', 'leads']).modes, ['team', 'two-lead']);
  const modes = cli.options(['05', '--mode', 'leads', '--probe']).modes;
  assert.deepEqual(cli.schedule({ tasks: ['05'], modes, repeat: 2 }).map(item => item.mode + item.round),
    ['team-probe1', 'two-lead-probe1', 'two-lead-probe2', 'team-probe2']);
  assert.throws(() => cli.options(['05', '--probe']), /--probe 只用于 --mode/);
});

test('the split goes through the app\'s bridge and says why where it cannot: no positions, a refusal, a pane that fails, another model', async t => {
  const run = (window, more) => splitLead(window.page, { projectId: 'p' }, { program: PROGRAM, lead: LEAD, limitMs: 2000, wait: async () => t.mock.timers.tick(1000), ...more });
  const good = stand(t);
  assert.deepEqual(await run(good), { positions: POSITIONS, researcher: { seat: 'research-lead', ...LEAD } });
  good.project.terminals[1].error = '没有登录';
  await assert.rejects(run(good), /研究员没有启动成功：没有登录/);
  delete good.agentrix.leadPositions;
  await assert.rejects(run(good), /没有研究员和工程经理两个岗位.*Agentrix 1\.0\.0，安装包 a\.exe/);
  t.mock.timers.reset();
  await assert.rejects(run(stand(t, { split: { ok: false, reason: '先打开指挥家模式' } })), /没能分成研究员和工程经理：先打开指挥家模式/);
  t.mock.timers.reset();
  await assert.rejects(run(stand(t, { panes: { r: 'starting' } })), /2 秒内没有都准备好：研究员 starting，工程经理 idle/);
  t.mock.timers.reset();
  await assert.rejects(run(stand(t, { seat: { ...LEAD, model: 'gpt-6.2-sol' } })), /研究员的模型和总指挥不同/);
});

// Plays `script` ([time, what happens]) as the wait looks every 3 seconds, and gives the end with the recorded conversation.
async function play(t, window, script, { positions = POSITIONS, onLook } = {}) {
  await recordLead(window.page, 'p');
  const steps = [...script];
  const wait = async ms => {
    const next = Date.now() + ms;
    while (steps.length && steps[0][0] <= next) { const [at, step] = steps.shift(); window.at(at); step(); }
    window.at(next);
  };
  if (positions) Object.assign(window.project, { positions, terminals: [{ id: 'm' }, { id: 'r' }] });
  const end = await waitForEnd(window.page, { projectId: 'p', positions }, path.join(os.tmpdir(), 'agx-no-project'),
    { sentAt: 0, quietMs: 60000, limitMs: 600000, wait, onLook });
  return { end, rec: window.rec() };
}

const TOKENS = { input: 10, cachedInput: 5, cacheWrite: 0, output: 4 };
const turn = (window, pane, from, to, status = 'completed') => [[from, () => window.emit(pane, 'turn.started', {})], [to, () => window.emit(pane, 'turn.completed', { status, tokens: TOKENS })]];
const inOrder = steps => steps.sort((a, b) => a[0] - b[0]);

test('the run is done once the report was relayed, and its figures stand by position', async t => {
  const window = stand(t);
  const { end, rec } = await play(t, window, inOrder([...turn(window, 'r', 1000, 9000), [5000, () => window.letter('researcher', 'task', { status: 'waiting' })],
    [10000, () => window.letter('researcher', 'task', { at: 5000 })], ...turn(window, 'm', 10001, 90000), [89000, () => window.letter('manager', 'report', { status: 'done' })],
    ...turn(window, 'r', 91000, 95000), [94000, () => window.say('r', 'told:0', '做完了')]]));
  assert.deepEqual([end.status, end.finishedAt], ['done', 96000]);
  assert.deepEqual(figures(rec, POSITIONS, 0), { handOverMs: 5000, letters: { total: 2, toManager: 1, toResearcher: 1, kinds: { task: 1, report: 1 } }, turns: { researcher: 2, manager: 1 } });
  const usage = usageReport({ lead: leadUsage(ofPane(rec, 'm'), LEAD.model), researcher: { ...leadUsage(ofPane(rec, 'r'), LEAD.model), seat: 'research-lead' }, roles: [], subagents: [] });
  assert.deepEqual([usage.orchestrator.outputTokens, usage.researcher.outputTokens, usage.researcher.messages, usage.families.Claude.outputTokens], [4, 8, 1, 12]);
});

test('a run at rest that never came to its end is an error that says where it stopped; a letter that waits keeps it going', async t => {
  const window = stand(t), task = [5000, () => window.letter('researcher', 'task')];
  const none = await play(t, window, turn(window, 'r', 1000, 9000));
  assert.deepEqual([none.end.status, none.end.finishedAt], ['error', null]);
  assert.match(none.end.error, /没有把任务交给工程经理/);
  const rec = (letters, said = []) => ({ letters: letters.map(([kind, at]) => ({ kind, at, task: 1, title: '甲' })), said });
  assert.match(notTold(rec([['task', 1], ['question', 2], ['word', 3]]), POSITIONS), /任务 1“甲”没有报告.*question/);
  assert.match(notTold(rec([['task', 1], ['report', 2], ['change', 3]]), POSITIONS), /change/);
  const told = (firstAt, text, terminalId = 'r') => ({ terminalId, firstAt, text });
  for (const item of [told(1, '交出去了'), told(3, '答二：node --test'), told(3, '做完', 'm')]) assert.match(notTold(rec([['task', 1], ['report', 2]], [item]), POSITIONS), /没有转达/);
  assert.equal(notTold(rec([['task', 1], ['report', 2]], [told(3, '做完了')]), POSITIONS), null);
  window.at(0);
  const waits = await play(t, window, inOrder([...turn(window, 'r', 1000, 9000), task, [6000, () => window.letter('manager', 'question', { status: 'waiting' })]]));
  assert.equal(waits.end.status, 'timeout');
});

const ANSWERS = ['答一：toolbelt', '答二：不知道', '答三：1.0.0'];
// Answers each question sent, `after` ms later, in a turn of its own or in the one that runs.
function answering(window, questions, pane, after, ownTurn = true) {
  let due = [], told = 0;
  return async ({ rec }) => {
    for (const [at, step] of due.splice(0)) if (at <= Date.now()) step(at); else due.push([at, step]);
    await askNext(window.page, pane === 'r' ? POSITIONS : null, questions, rec, 'id' + told);
    if (window.sent.length === told) return;
    const text = ANSWERS[told], id = 'a' + told++;
    due = [[Date.now() + after, () => { if (ownTurn) window.emit(pane, 'turn.started'); window.say(pane, id, text.slice(0, 3)); }],
      [Date.now() + 2 * after, () => { window.say(pane, id, text.slice(3)); if (ownTurn) window.emit(pane, 'turn.completed', { status: 'completed' }); }]];
  };
}

test('--probe asks the Researcher while the manager works, times the first and the last word, and sees the manager\'s turn untouched', async t => {
  const window = stand(t), questions = loadQuestions(TASK);
  const { end, rec } = await play(t, window, inOrder([...turn(window, 'r', 100, 200), [150, () => window.letter('researcher', 'task')], ...turn(window, 'm', 1000, 60000),
    [59000, () => window.letter('manager', 'report', { status: 'done' })], ...turn(window, 'r', 61000, 63000), [62000, () => window.say('r', 'told', '做完了')]]),
  { onLook: answering(window, questions, 'r', 3000) });
  assert.equal(end.status, 'done');
  assert.deepEqual(window.sent.map(([pane, session]) => pane + session), ['rs-r', 'rs-r', 'rs-r']);
  const probes = probeReport(rec, questions);
  assert.deepEqual(probes.map(probe => [probe.sentAt, probe.firstWordMs, probe.lastWordMs, probe.correct, probe.untouched]),
    [[6000, 3000, 6000, true, true], [27000, 3000, 6000, false, true], [48000, 3000, 6000, true, true]]);
  const letter = { ...rec, letters: [...rec.letters, { from: 'researcher', kind: 'word', at: 10000 }] };
  assert.deepEqual(probeReport(letter, questions).map(probe => probe.untouched), [false, true, true], 'a letter the question brought the manager');
});

test('the one lead of a team gets the same questions; an answer inside its working turn is no untouched one, and what was not asked says so', async t => {
  const window = stand(t), questions = loadQuestions(TASK);
  const { end, rec } = await play(t, window, turn(window, 'm', 1000, 20000), { positions: null, onLook: answering(window, questions, 'm', 3000, false) });
  assert.equal(end.status, 'done');
  const probes = probeReport(rec, questions);
  assert.deepEqual([probes[0].firstWordMs, probes[0].untouched, probes.slice(1).map(probe => probe.asked)], [3000, false, [false, false]]);
  assert.equal(window.sent[0][0], 'm');
  window.agentrix.nativeSession.send = async () => ({ ok: false, error: '会话已停止' });
  window.at(30000);
  window.emit('m', 'turn.started');
  window.at(40000);
  await askNext(window.page, null, questions, { questions: [], said: [] }, 'x');
  await Promise.resolve();
  assert.equal(rec.questions.at(-1).refused, '会话已停止');
});

test('a task without the fields the questions ask for is refused before anything starts', t => {
  const starter = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bench-probe-'));
  t.after(() => fs.promises.rm(starter, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  fs.writeFileSync(path.join(starter, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
  assert.throws(() => loadQuestions({ starter }), /没有 scripts\.test/);
});

test('the summary adds the positions and the waits, with the Researcher in the totals, and leaves other summaries as they are', () => {
  const probe = (firstWordMs, more) => ({ asked: true, firstWordMs, lastWordMs: firstWordMs + 1000, correct: true, untouched: true, ...more });
  const run = (mode, startedAt, more) => report.runRow({ task: '05', mode, status: 'done', startedAt, elapsedMs: 100000, usage: { orchestrator: { turns: 1, inputTokens: 10, outputTokens: 2 },
    ...(more.twoLead && { researcher: { inputTokens: 5, outputTokens: 3 } }), runs: [] }, ...more });
  const twoLead = { handOverMs: 12000, letters: { toManager: 1, toResearcher: 2 }, turns: { researcher: 3, manager: 1 } };
  const runs = [run('two-lead-probe', 1, { twoLead, probes: [probe(2500), probe(4000, { untouched: false }), { asked: false }] }),
    run('two-lead-probe', 2, { twoLead, probes: [probe(6000), probe(null, { lastWordMs: null, correct: null }), { asked: false }] }), run('team-probe', 3, { probes: [probe(50000)] })];
  const summary = report.summaryMarkdown({ label: '试', runs });
  for (const line of ['| 05 | 研究员和工程经理（中途提问） | 1 | 12 | 1 / 2 | 3 / 1 | 5 / 3 | 2.5 / 3.5 | 4 / 5 | 没问 | 2/2 | 1/2 |',
    '| 05 | 研究员和工程经理（中途提问） | 2 | 12 | 1 / 2 | 3 / 1 | 5 / 3 | 6 / 7 | 没回答 | 没问 | 1/2 | 2/2 |',
    '| 05 | 研究员和工程经理（中途提问） | 中位数 | 12 | 1 / 2 | 3 / 1 | 5 / 3 | 三问合计 4 / 5 |', '| 05 | 团队（中途提问） | 1 | — | — | — | — | 50 / 51 | 没问 |']) {
    assert.ok(summary.includes(line), line + '\n' + summary);
  }
  assert.deepEqual([runs[0].input, runs[0].output], [15, 5]);
  assert.ok(!report.summaryMarkdown({ label: '旧', runs: [run('team', 1, {})] }).includes('两个岗位'));
});
