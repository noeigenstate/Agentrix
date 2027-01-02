// Runs one benchmark task once in an isolated Agentrix window, as a team (conductor mode on), as a team whose lead is split into
// Researcher and Engineering Manager (two-lead), or solo (conductor mode off), and
// records the time, the model usage Agentrix recorded, the solver's own `npm test` and the hidden tests' result.
// Usage, record sources and where each file lives: bench/README.md.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { loadTask, isDirectory } = require('./lib/task.cjs');
const { createProject, saveDiff, copyTree, moveProject } = require('./lib/project.cjs');
const { realProfileDir, prepareProfile, templateLead } = require('./lib/profile.cjs');
const { agentOfModel, workerIds } = require('../electron/features/cli-adapters/workers.cjs');
const { writeFileAtomic } = require('../electron/atomic-write.cjs');
const app = require('./lib/app.cjs');
const { programOf, ownFolders, programText } = require('./lib/program.cjs');
const { Resources } = require('./lib/resources.cjs');
const { recordLead, recorded, look, waitForEnd } = require('./lib/watch.cjs');
const { roleRuns, subagentRuns, leadUsage, usageReport, shown } = require('./lib/usage.cjs');
const { stagesOf, liveStage } = require('./lib/stages.cjs');
const { grade, selfTest } = require('./lib/grade.cjs');
const { namedGrade, readNames, pointsOfTask, scorePoints } = require('./lib/points.cjs');
const { solverSessions, checkLeak, voidReason } = require('./lib/leak.cjs');
const { gradeStrict } = require('./lib/strict.cjs');
const { drawSeed, isSeed } = require('./lib/seed.cjs');
const { lockOwner, releaseDeadLock } = require('./lib/driver.cjs');
const { OWN_AGENTS_ASK, ownAgentsPrompt, ownAgentsLead, ownAgentsCheck, ownAgentsUsage } = require('./lib/own-agents.cjs');
const { splitLead, ofPane, figures } = require('./lib/two-lead.cjs');
const { loadQuestions, askNext, probeReport } = require('./lib/probe.cjs');

const QUIET_MS = 60 * 1000;
const MODES = { team: true, 'two-lead': true, solo: false };
// What the builder seats run on, as results.json's seatModels says: the template's own seats, or the orchestrator's model,
// effort and speed (--same-model), a run named team-same so its numbers never mix with the template team's.
const SEAT_MODELS = { template: 'template', sameModel: 'same-as-lead' };
// The model a solo run's lead takes on each CLI when --solo-model is not given and the real orchestrator runs on another CLI.
const SOLO_MODELS = { claude: 'claude-opus-5-6', codex: 'gpt-6.2-sol', agy: 'gemini-4-neon' };
const SOLO_EFFORTS = ['low', 'medium', 'high'];
const SOLO_FLAGS = ['solo-model', 'effort', 'fast', 'no-fast'];
// --developers: how many developer seats the team has in all, the copies added as the app's "dispatch the same role" does;
// such a run is named team-wide so its numbers never mix with the template team's.
const DEVELOPERS = { min: 2, max: 6 };
const help = 'node bench/run.cjs <题号> <team|two-lead|solo> [--probe] [--same-model] [--developers <2-6>] [--own-agents] [--solo-agent <claude|codex|agy> [--solo-model <模型>]'
  + ' [--effort <low|medium|high>] [--fast|--no-fast]] [--dry-run] [--seed <评分种子>] [--tasks <题目目录>]'
  + ' [--source-profile <真实配置目录>] [--app <Agentrix.exe>]';
// How long a run that sent its prompt waits for the lead's session to write its mode file, which the own-agents check reads.
const SESSION_WAIT_MS = 60 * 1000;

// The orchestrator a solo run asks for: the CLI, its model and the effort and speed it names (else the template's).
// Without --solo-agent it is the real template's orchestrator (`real`), as in a team run, and the run stays the plain solo run.
function soloLead(values, real) {
  const agent = values['solo-agent'];
  if (agent === undefined) {
    const given = SOLO_FLAGS.filter(flag => values[flag] !== undefined);
    if (given.length) throw new Error('--' + given.join('、--') + ' 要和 --solo-agent 一起用\n用法：' + help);
    return real;
  }
  if (!workerIds().includes(agent)) throw new Error('--solo-agent 只能是 ' + workerIds().join('、') + '\n用法：' + help);
  const model = values['solo-model'] ?? (agent === real.agent ? real.model : SOLO_MODELS[agent]);
  if (!model || agentOfModel(model) !== agent) throw new Error('--solo-model ' + model + ' 不归 ' + agent + ' 运行\n用法：' + help);
  const { effort } = values;
  if (effort !== undefined && !SOLO_EFFORTS.includes(effort)) throw new Error('--effort 只能是 ' + SOLO_EFFORTS.join('、') + '\n用法：' + help);
  if (values.fast && values['no-fast']) throw new Error('--fast 和 --no-fast 只能选一个\n用法：' + help);
  const fast = values.fast ? true : values['no-fast'] ? false : undefined;
  if (model === real.model && effort === undefined && fast === undefined) return real;
  return { agent, model, ...(effort !== undefined && { effort }), ...(fast !== undefined && { fast }) };
}

// A solo run on the real template's orchestrator keeps the name solo; any other lead is named by its CLI (solo-codex), so
// its numbers never mix with the plain solo's.
const soloMode = (lead, real) => lead === real ? 'solo' : 'solo-' + lead.agent;
// A solo run with --own-agents is named multi-<CLI> (multi-claude), so its numbers mix with neither solo nor solo-<CLI>.
const ownAgentsMode = lead => 'multi-' + lead.agent;

function options(argv, readLead = templateLead) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    'dry-run': { type: 'boolean' }, tasks: { type: 'string' }, 'source-profile': { type: 'string' }, 'same-model': { type: 'boolean' },
    developers: { type: 'string' }, 'solo-agent': { type: 'string' }, 'solo-model': { type: 'string' }, effort: { type: 'string' }, fast: { type: 'boolean' },
    'no-fast': { type: 'boolean' }, 'own-agents': { type: 'boolean' }, app: { type: 'string' }, seed: { type: 'string' },
    probe: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) return { help: true };
  const [task, mode] = positionals, sameModel = !!values['same-model'], probe = !!values.probe;
  if (!task || !Object.hasOwn(MODES, mode) || positionals.length > 2) throw new Error('用法：' + help);
  if (sameModel && mode !== 'team') throw new Error('--same-model 只用于 team\n用法：' + help);
  const wide = values.developers !== undefined, developers = wide ? Number(values.developers) : 1;
  if (wide && (mode !== 'team' || sameModel)) throw new Error('--developers 只用于不带 --same-model 的 team\n用法：' + help);
  if (wide && !(Number.isInteger(developers) && developers >= DEVELOPERS.min && developers <= DEVELOPERS.max)) {
    throw new Error('--developers 要是 ' + DEVELOPERS.min + ' 到 ' + DEVELOPERS.max + ' 的整数\n用法：' + help);
  }
  if (probe && (!MODES[mode] || sameModel || wide)) throw new Error('--probe 只用于 team 和 two-lead，不能带 --same-model 或 --developers\n用法：' + help);
  const seed = /^\d+$/.test(values.seed) ? Number(values.seed) : NaN;
  if (values.seed !== undefined && !isSeed(seed)) throw new Error('--seed 要是 0 到 2147483647 的整数\n用法：' + help);
  const solo = ['solo-agent', ...SOLO_FLAGS, 'own-agents'].filter(flag => values[flag] !== undefined);
  if (MODES[mode] && solo.length) throw new Error('--' + solo.join('、--') + ' 只用于 solo\n用法：' + help);
  const sourceProfile = path.resolve(values['source-profile'] ?? realProfileDir()), real = readLead(sourceProfile);
  const ownAgents = !!values['own-agents'], asked = soloLead(values, real), lead = ownAgents ? ownAgentsLead(asked) : asked;
  const name = sameModel ? 'team-same' : developers > 1 ? 'team-wide' : MODES[mode] ? mode : ownAgents ? ownAgentsMode(lead) : soloMode(lead, real);
  // A run with questions in between is named apart, so its numbers never mix with those of a run left alone.
  return { task, mode: probe ? name + '-probe' : name, conductor: MODES[mode], sameModel,
    ...(mode === 'two-lead' && { twoLead: true }), ...(probe && { probe }), ...(developers > 1 && { developers }), ...(ownAgents && { ownAgents }),
    seatModels: sameModel ? SEAT_MODELS.sameModel : SEAT_MODELS.template, lead, dryRun: !!values['dry-run'],
    tasks: path.resolve(values.tasks ?? path.join(__dirname, 'tasks')), sourceProfile, ...(values.app && { app: path.resolve(values.app) }),
    ...(values.seed !== undefined && { seed }) };
}

const WORK_ROOT = path.join(os.tmpdir(), 'agentrix-bench');
// Results live in this checkout's ignored .test-output/, away from the temporary folders the solvers work in.
const RESULTS_ROOT = path.join(app.root, '.test-output', 'bench');

function makeDir(dir) {
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

// Two folders per run with the same id: the work folder holds only the solver's project and the profile, and the project
// moves to the results folder once graded; the results folder holds everything recorded, including the diff and the test outputs.
function newRun(task, mode) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const id = stamp + '-' + task + '-' + mode + '-' + crypto.randomBytes(2).toString('hex');
  return { id, dir: makeDir(path.join(WORK_ROOT, id)), results: makeDir(path.join(RESULTS_ROOT, id)) };
}

// Task code still under the work root, from this run or an earlier one: a project (which would hold any hidden/ or
// solution/ copy) or an older version's solution-check/. Any found is reported.
function workLeftovers() {
  let runs = [];
  try { runs = fs.readdirSync(WORK_ROOT); } catch { return []; }
  return runs.flatMap(id => ['project', 'solution-check'].map(part => path.join(WORK_ROOT, id, part)).filter(isDirectory));
}

// Moves the graded project into the results folder; a project that could not be removed stays recorded and announced.
async function moveOut(projectDir, results) {
  results.project = await moveProject(projectDir, path.join(results.resultsDir, 'project'));
  if (results.project?.left) console.error('做题项目没能从临时目录移走，残留在：' + results.project.left + '（' + results.project.error + '）');
}

// Stops what still runs after the time limit, as the owner's stop buttons would, so nothing edits the project after the end.
async function stopEverything(page, projectId) {
  const project = (await app.state(page)).projects.find(item => item.id === projectId);
  for (const pane of project?.terminals ?? []) {
    for (const item of (pane.agentUsage?.calls ?? []).flatMap(group => group.items ?? [])) {
      if (['starting', 'preparing', 'running'].includes(item.state)) await page.evaluate(([id, call]) => window.agentrix.stopAgent(id, call), [pane.id, item.id]).catch(() => {});
    }
    if (pane.nativeRuntimeSessionId) {
      await page.evaluate(([id, session]) => window.agentrix.nativeSession.interrupt(id, session), [pane.id, pane.nativeRuntimeSessionId]).catch(() => {});
    }
  }
}

// The roles' cards at the end: how many entries main holds for the project's panes, how many cards the window has and how many of them can be seen,
// so a run whose roles worked but whose cards the owner never saw shows in the results.
async function roomCards(page, projectId) {
  const project = (await app.state(page)).projects.find(item => item.id === projectId);
  let held = 0;
  for (const pane of project?.terminals ?? []) {
    const got = await page.evaluate(([id, terminal]) => window.agentrix.room.entries?.(id, terminal), [projectId, pane.id]).catch(() => null);
    held += got?.ok ? got.value.entries.length : 0;
  }
  const drawn = await page.evaluate(() => [...document.querySelectorAll('[data-room-entry]')].map(node => node.getClientRects().length > 0)).catch(() => []);
  return { held, drawn: drawn.length, shown: drawn.filter(Boolean).length };
}

// What the run is doing now and whether it waits for the owner, for the batch's progress line; saved only when it changes.
function trackProgress(ctx, results, seen) {
  let stage;
  // The app may be writing the database this moment; the next look reads it.
  try { stage = liveStage(roleRuns(ctx.project.dir), ctx.conductor); } catch { return; }
  const waiting = !!seen.waitingForOwner;
  if (results.progress?.stage === stage && results.progress.waiting === waiting) return;
  results.progress = { stage, waiting };
  ctx.save();
}

// The window part of a run: up to the open conversation in a dry run; otherwise the prompt, the wait and the lead's record.
async function windowRun(ctx, results) {
  const { page } = ctx.session = await app.launchApp(ctx.program, ctx.profile, ctx.resultsDir);
  await ctx.resources?.setMain(ctx.session.app);
  const ids = await app.addProject(ctx.session.app, page, ctx.project.dir);
  results.team = await app.checkTeam(page, ids, { conductor: ctx.conductor, projectDir: ctx.project.dir, sameModel: ctx.sameModel, lead: ctx.lead });
  if (!ctx.conductor) results.soloLead = soloRecord(ctx.lead.agent, results.team.lead, ctx.ownAgents);
  if (ctx.ownAgents) checkOwnAgents(ctx, ids, results);
  if (ctx.twoLead) {
    const { positions, researcher } = await splitLead(page, ids, ctx);
    ids.positions = ctx.positions = positions;
    results.twoLead = { positions, researcher };
  }
  await app.openConversation(page, ids.projectId, ids.positions?.researcher);
  await recordLead(page, ids.projectId);
  if (ctx.dryRun) {
    // One look the way the wait looks, with nothing sent: no turn, so the run reads as not finished.
    const seen = await look(page, ids, ctx.project.dir);
    results.dryLook = { turns: seen.rec.turns.length, leadIdle: seen.leadIdle, activeCalls: seen.activeCalls, openRuns: seen.openRuns };
    results.screenshot = await app.screenshot(page, path.join(ctx.resultsDir, 'dry-run.png'));
    return;
  }
  results.sentAt = await app.sendPrompt(page, ids.projectId, ctx.ownAgents ? ownAgentsPrompt(ctx.task.prompt) : ctx.task.prompt, ids.positions?.researcher);
  ctx.resources?.phase('work', results.sentAt);
  if (ctx.ownAgents) await checkStartedSession(ctx, ids, results);
  ctx.stage('等待完成');
  // The task's grade.json may give a longer wait (runTimeoutSec) for a long task; otherwise 60 minutes.
  const limitMs = results.limitMs = ctx.task.grade.runTimeoutSec * 1000;
  console.log('[' + ctx.mode + '] 已发出题目消息，等待完成（最长 ' + Math.round(limitMs / 60000) + ' 分钟）…');
  const end = await waitForEnd(page, ids, ctx.project.dir, { sentAt: results.sentAt, quietMs: QUIET_MS, limitMs,
    async onLook(seen) {
      if (ctx.resources) ctx.resources.rolesRunning = seen.activeCalls;
      trackProgress(ctx, results, seen);
      if (ctx.questions) await askNext(page, ids.positions, ctx.questions, seen.rec, crypto.randomUUID());
    } });
  delete results.progress;
  ctx.resources?.phase('settle', end.finishedAt ?? Date.now());
  Object.assign(results, endRecord(end, results.sentAt));
  if (end.status === 'timeout') await stopEverything(page, ids.projectId);
  ctx.leadTurns = await recorded(page);
  if (ids.positions) Object.assign(results.twoLead, figures(ctx.leadTurns, ids.positions, results.sentAt));
  if (ctx.questions) results.probes = probeReport(ctx.leadTurns, ctx.questions);
  results.screenshot = await app.screenshot(page, path.join(ctx.resultsDir, 'end.png'));
  results.roomCards = await roomCards(page, ids.projectId);
}

// Starts the recording of the run's processes, before the app starts. A run it cannot start for goes on without it and says so.
const startResources = (ctx, results) => Resources.start({ file: path.join(ctx.resultsDir, 'resources.json'), own: ownFolders(ctx.program) }).catch(error => {
  results.resources = { error: error.message };
  console.error('这次运行没有资源记录：' + error.message);
  return null;
});

// Quits the app the way the owner does, records what outlived it, ends that by process number and writes resources.json.
async function closeWindow(ctx, results) {
  const { session, resources } = ctx;
  try {
    if (!session || !resources?.record.main) return;
    await resources.quit(session);
    const cleared = await resources.clear();
    results.resources = { ...await resources.finish(results.sentAt), cleared, ...(resources.quitError && { quitError: resources.quitError }) };
    const { left } = resources.afterQuit.checks.at(-1);
    if (left.length) console.error('退出 30 秒后还有 ' + left.length + ' 个进程，已按进程号结束：' + left.map(item => item.name + ' ' + item.pid).join('、'));
  } catch (error) {
    results.resources = { error: error.message };
    console.error('资源记录没有写完：' + error.message);
  } finally {
    resources?.stop();
    if (session && !results.resources?.file) await app.closeApp(session.app).catch(error => console.error(error.message));
  }
}

// What the wait's end puts in results.json: a failed run keeps its reason and has no time, so it never counts as done.
const endRecord = (end, sentAt) => ({ status: end.status, ...(end.error && { error: end.error }), finishedAt: end.finishedAt,
  waitingForOwner: end.last?.waitingForOwner ?? null, elapsedMs: end.finishedAt ? end.finishedAt - sentAt : null });

// The app must leave the lead its CLI's own sub-agents; the verdict is recorded and a run they are off for stops.
function checkOwnAgents(ctx, ids, results, check = ownAgentsCheck(ctx.profile, ids.terminalId, results.team.conductor)) {
  results.ownAgents.checks.push(check);
  if (check.off) throw new Error('应用禁用了总指挥的自带子代理（' + check.by + '）：' + JSON.stringify(check.sessions));
  return check;
}

// Once the prompt is sent the lead's session starts and the app writes its mode file; the check reads that file then.
async function checkStartedSession(ctx, ids, results) {
  for (const end = Date.now() + SESSION_WAIT_MS; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 1000))) {
    const check = ownAgentsCheck(ctx.profile, ids.terminalId, results.team.conductor);
    if (check.sessions.length) return checkOwnAgents(ctx, ids, results, check);
  }
  throw new Error('发出题目后 ' + SESSION_WAIT_MS / 1000 + ' 秒内总指挥会话没有写出模式文件，核对不了自带子代理');
}

// The reference answer over the starter, tested and graded like a solver's project. The copy sits in the results folder,
// never under the work root where a solver could find it, and is removed afterwards.
async function checkSolution(ctx, results) {
  const { task } = ctx;
  if (!isDirectory(task.solution)) throw new Error('题目缺少 solution/：' + task.dir);
  const dir = path.join(ctx.resultsDir, 'solution-check');
  try {
    copyTree(task.starter, dir);
    copyTree(task.solution, dir);
    results.solutionNpmTest = await selfTest(task, dir, path.join(ctx.resultsDir, 'solution-npm-test.txt'));
    const result = await grade(task, dir, path.join(ctx.resultsDir, 'solution-grade.txt'), ctx.seed);
    results.solutionGrade = { ...result, ok: result.failed === 0 && result.passed > 0 && result.exitCode === 0 };
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
}

// The context window of each model that reported one: the lead's and the members' from the app's events, Codex's from its sessions too.
function contextWindows(recorded = {}, leadModel, roles, sessions) {
  const windows = new Map(sessions.filter(({ model, window }) => model && window).map(({ model, window }) => [model, window]));
  for (const [id, window] of Object.entries(recorded)) {
    const model = id === 'lead' ? leadModel : roles.find(run => run.id === id)?.model;
    if (model) windows.set(model, window);
  }
  return [...windows].map(([model, window]) => ({ model, window }));
}

// What the solvers did, saved in solver-actions.jsonl, and whether that voids the run.
function checkSolvers(ctx, results, roles) {
  const sessions = solverSessions({ projectDir: ctx.project.dir, from: results.sentAt ?? results.startedAt ?? Date.now(), homes: ctx.homes });
  const { actions, leak } = checkLeak({ sessions, roles, place: { runId: results.runId, root: app.root, tasks: path.dirname(ctx.task.dir), home: os.homedir() } });
  fs.writeFileSync(path.join(ctx.resultsDir, 'solver-actions.jsonl'), actions.map(action => JSON.stringify(action) + '\n').join(''));
  results.contextWindows = contextWindows(ctx.leadTurns?.windows, results.team?.lead?.model, roles, sessions);
  results.leak = leak;
  results.voided = voidReason(leak);
  if (results.voided) console.error('这次运行作废：' + results.voided);
}

// The hidden tests on the project, and its points by the reference answer's list of tests, which is kept beside the runs' folders.
async function gradeHidden(ctx, results) {
  const output = path.join(ctx.resultsDir, 'grade-output.txt');
  results.grade = await grade(namedGrade(ctx.task), ctx.project.dir, output, ctx.seed);
  try { results.points = scorePoints(await pointsOfTask(ctx.task, path.join(path.dirname(ctx.resultsDir), '_points')), readNames(fs.readFileSync(output, 'utf8'))); } catch (error) {
    console.error('没有算出得分：' + error.message);
    results.points = { error: error.message };
  }
}

// After the window closed: usage from the records, the diff for the blind review, the solver's own `npm test`, then the
// hidden tests and the task's strict ones. `npm test` must come before grade() copies hidden/ in, or `node --test` would run the hidden tests too.
async function afterRun(ctx, results) {
  fs.writeFileSync(path.join(ctx.resultsDir, 'lead-turns.json'), JSON.stringify(ctx.leadTurns ?? null, null, 2));
  const usageOf = (turns, seat) => leadUsage(turns, seat?.model ?? null, seat?.agent ?? null), { positions } = ctx;
  const lead = usageOf(positions ? ofPane(ctx.leadTurns, positions.manager) : ctx.leadTurns, results.team?.lead);
  const researcher = positions ? { ...usageOf(ofPane(ctx.leadTurns, positions.researcher), results.twoLead.researcher), seat: results.twoLead.researcher.seat } : null;
  const subagents = subagentRuns(ctx.profile), roles = roleRuns(ctx.project.dir);
  results.usage = usageReport({ lead, researcher, roles, subagents });
  results.stages = stagesOf({ sentAt: results.sentAt, end: results.finishedAt ?? results.sentAt + results.limitMs, runs: [...roles, ...subagents],
    turns: ctx.leadTurns?.turns, agent: results.team?.lead?.agent ?? ctx.lead?.agent });
  try { checkSolvers(ctx, results, roles); } catch (error) {
    console.error('没有查成做题方碰过什么：' + error.message);
    results.leak = { error: error.message };
  }
  if (ctx.ownAgents) results.ownAgents.usage = ownAgentsUsage(results.team?.lead?.agent ?? ctx.lead.agent, subagents);
  results.diff = saveDiff(ctx.project, path.join(ctx.resultsDir, 'changes.diff'));
  results.npmTest = await selfTest(ctx.task, ctx.project.dir, path.join(ctx.resultsDir, 'npm-test-output.txt'));
  await gradeHidden(ctx, results);
  ctx.stage('更严验收');
  results.strict = await gradeStrict(ctx.task, ctx.project.dir, path.join(ctx.resultsDir, 'strict-output'), ctx.seed).catch(error => {
    console.error('更严验收没有评成：' + error.message);
    return { error: error.message };
  });
}

// What a solo run's lead ran on, as results.json's soloLead says: first what the profile asked for, then what the app resolved.
// A lead with its own sub-agents also records whether ultracode is on.
const soloRecord = (agent, seat, own = false) => ({ agent: seat?.agent ?? agent, model: seat?.model ?? null, effort: seat?.effort ?? null,
  fast: seat?.fast ?? null, ...(own && { ultracode: seat?.ultracode === true }) });
function soloText(lead, own) {
  if (!lead) return '';
  const words = [lead.agent, lead.model, lead.effort ?? '默认强度', lead.fast ? '快速' : '非快速', ...lead.ultracode ? ['ultracode'] : []];
  const used = own?.usage ? ' · 自带子代理 ' + own.usage.runs + ' 次' : '';
  return ' · ' + (own ? '自带多代理 ' : '单兵 ') + words.join(' ') + used;
}

const minutes = ms => Number.isFinite(ms) ? Math.floor(ms / 60000) + ':' + String(Math.round(ms / 1000) % 60).padStart(2, '0') : '未知';
const counts = run => shown(run?.passed) + ' 过 / ' + shown(run?.failed) + ' 失败';
const strictText = strict => strict ? ' · 更严验收 ' + (strict.error ? '没有评成' : '漏 ' + strict.missed.length + ' / ' + strict.tests.length) : '';
const pointsText = points => points && !points.error ? ' · 得分 ' + Math.round(points.score * 10) / 10 : '';
const thousands = value => typeof value === 'number' ? (value / 1000).toFixed(1) + 'k' : value ?? '未知';

function summary(results) {
  const head = '[' + results.mode + (results.dryRun ? ' 试运行' : '') + '] ' + results.task + ' ' + results.status + (results.voided ? '（作废）' : '');
  if (results.error) return head + ' · ' + results.error + ' · ' + results.resultsFile;
  if (results.dryRun) {
    return head + ' · 指挥家模式' + (results.team?.conductor ? '开' : '关') + soloText(results.soloLead, results.ownAgents)
      + ' · 参考答案 npm test ' + counts(results.solutionNpmTest) + '，隐藏测试 ' + counts(results.solutionGrade) + ' · ' + results.resultsFile;
  }
  const families = Object.entries(results.usage?.families ?? {}).map(([name, value]) => name + ' 输出 ' + thousands(value.outputTokens)).join(' / ');
  return head + soloText(results.soloLead, results.ownAgents) + ' · 用时 ' + minutes(results.elapsedMs) + ' · npm test ' + counts(results.npmTest)
    + ' · 隐藏测试 ' + counts(results.grade) + pointsText(results.points) + strictText(results.strict) + ' · ' + families + ' · ' + results.resultsFile;
}

// Takes the GUI lock with this driver's process number in it. While it waits, a lock whose bench driver no longer runs
// (ended from outside before its cleanup) is removed at once rather than after gui-lock.mjs's 20 minutes; a lock held by a
// running holder is named once, so a waiting run says what it waits for.
async function withBenchLock(runId, run) {
  const { withGuiLock } = await app.scripts('gui-lock.mjs');
  let named = null;
  const sweep = () => {
    const lock = releaseDeadLock();
    if (lock?.held?.startsWith(lockOwner(runId) + ' ')) return;
    if (lock?.released) console.error('上一次对比 ' + lock.runId + ' 的驱动进程 ' + lock.pid + ' 已不在（没走到收尾就被结束），已清掉它留下的 GUI 锁');
    else if (lock?.held && lock.held !== named) console.error('GUI 锁被占用，等它放开：' + (named = lock.held));
  };
  sweep();
  const timer = setInterval(sweep, 5000);
  return withGuiLock(lockOwner(runId), async () => { clearInterval(timer); return run(); }).finally(() => clearInterval(timer));
}

// The stage the run is in, saved with results.json, so a driver ended from outside leaves a record of how far it got;
// leaving the process without the summary prints why.
function trackRun(results, save) {
  const ended = { summary: false };
  process.on('exit', code => {
    if (ended.summary) return;
    console.error('对比没有走完就退出了（退出码 ' + code + '），停在：' + results.stage);
    try { save(); } catch {}
  });
  return { ended, stage: name => { results.stage = name; save(); } };
}

async function main() {
  const opts = options(process.argv.slice(2));
  if (opts.help) { console.log(help); return; }
  const program = programOf(opts.app), task = loadTask(opts.tasks, opts.task), questions = opts.probe ? loadQuestions(task) : null;
  const run = newRun(task.id, opts.mode), seed = opts.seed ?? drawSeed();
  const results = { task: task.id, mode: opts.mode, app: program, conductor: opts.conductor, seatModels: opts.seatModels, dryRun: opts.dryRun, runId: run.id, runDir: run.dir,
    resultsDir: run.results, resultsFile: path.join(run.results, 'results.json'), startedAt: Date.now(), status: 'running', stage: null, lead: opts.lead, seed,
    ...(opts.ownAgents && { ownAgents: { ask: OWN_AGENTS_ASK, checks: [], usage: null } }) };
  const save = () => writeFileAtomic(results.resultsFile, JSON.stringify({ ...results, elapsed: minutes(results.elapsedMs) }, null, 2));
  const tracked = trackRun(results, save);
  const ctx = { ...opts, seed, program, task, questions, runDir: run.dir, resultsDir: run.results, profile: path.join(run.dir, 'profile'), stage: tracked.stage, save };
  console.log('[' + opts.mode + '] 做题目录 ' + run.dir + '，结果目录 ' + run.results);
  console.log('[' + opts.mode + '] 测的软件：' + programText(program));
  try {
    ctx.stage('准备项目');
    ctx.project = createProject(task, path.join(run.dir, 'project'));
    results.base = ctx.project.base;
    const prepared = prepareProfile(opts.sourceProfile, ctx.profile, opts.conductor, { sameModel: opts.sameModel, lead: opts.lead, developers: opts.developers });
    results.runSettings = prepared.settings;
    if (!opts.conductor) results.soloLead = soloRecord(opts.lead.agent, prepared.template.roles.orchestrator, opts.ownAgents);
    if (!program.packaged) app.buildRenderer();
    ctx.stage('等 GUI 锁');
    await withBenchLock(run.id, async () => {
      ctx.stage('启动窗口');
      ctx.resources = await startResources(ctx, results);
      try { await windowRun(ctx, results); } catch (error) {
        if (ctx.session) results.screenshot = await app.screenshot(ctx.session.page, path.join(run.results, 'error.png'));
        throw error;
      } finally { await closeWindow(ctx, results); }
    });
    ctx.stage('评分');
    if (opts.dryRun) {
      await checkSolution(ctx, results);
      results.status = results.solutionGrade.ok ? 'dry-run-ok' : 'dry-run-failed';
    } else await afterRun(ctx, results);
  } catch (error) {
    Object.assign(results, { status: 'error', error: error.message });
    console.error(error.stack);
  } finally {
    await moveOut(path.join(run.dir, 'project'), results);
    results.endedAt = Date.now();
    results.workLeftovers = workLeftovers();
    if (results.workLeftovers.length) console.error('临时目录里还有题目的项目代码或参考答案：\n' + results.workLeftovers.join('\n'));
    results.stage = '结束';
    save();
    console.log(summary(results));
    tracked.ended.summary = true;
  }
  if (!['done', 'dry-run-ok'].includes(results.status)) process.exitCode = 1;
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { options, summary, soloRecord, endRecord, afterRun };
