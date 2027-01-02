// Runs the bench/tasks questions in solo mode (conductor mode off) and team mode (on) in a batch, one `node bench/run.cjs <task> <mode>`
// at a time, so each run is set up, measured and recorded exactly as a single bench run (isolated profile, the four run settings
// and team template copied read-only from the real profile, the same results.json). This script only orders the runs, lists
// their results folders in batch.json and writes summary.md; with --compare-app it alternates two builds on each task.
// A batch that compares solo with team, or two builds, writes its rule into batch.json before the first run and report.md after
// each; --iteration checks one change against the last accepted build and says keep or roll back. It changes no code itself.
// It also summarizes and compares runs bench/run.cjs wrote before.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { programOf, programText } from '../bench/lib/program.cjs';
import atomicWrite from '../electron/atomic-write.cjs';
import { drawSeed, gradingSeed } from '../bench/lib/seed.cjs';
import { progressLine } from '../bench/lib/stages.cjs';
import { hashTask } from '../bench/lib/strict.cjs';
import { readGrade } from '../bench/lib/task.cjs';
import { decideIteration, ITERATION, makeRule, sameRule } from '../bench/lib/verdict.cjs';
import { compareTable, MODE_NAMES, readGroup, readGroups, reportPage, sidesText, summaryMarkdown } from './mode-speed-check-report.mjs';

const { writeFileAtomic } = atomicWrite;
export const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
export const RUNNER = path.join(ROOT, 'bench', 'run.cjs');
const TASKS_DIR = path.join(ROOT, 'bench', 'tasks');
const MODES = ['solo', 'team', 'solo-codex', 'team-probe', 'two-lead', 'two-lead-probe', 'team-same', 'team-wide', 'multi-claude', 'multi-codex', 'multi-agy'];
// The modes --probe puts questions in, each then the mode <name>-probe.
const PROBED = ['team', 'two-lead'];
// The --mode names that run several modes: both is solo and team, leads one lead and two positions, vendors each CLI with its own sub-agents,
// full the full comparison: solo, team and a single GPT session, three rounds unless --repeat says otherwise.
const GROUPS = { both: ['solo', 'team'], full: ['solo', 'team', 'solo-codex'], leads: ['team', 'two-lead'], vendors: ['multi-claude', 'multi-codex', 'multi-agy'] };
// The bench/run.cjs arguments of a mode: team-same is the team with its builder seats on the orchestrator's model,
// two-lead the team with its lead split into Researcher and Engineering Manager, <mode>-probe with the owner's questions in between,
// team-wide the team with four developer seats, multi-<CLI> a solo lead on that CLI working with its own sub-agents.
const RUN_ARGS = { solo: ['solo'], team: ['team'], 'solo-codex': ['solo', '--solo-agent', 'codex'], 'team-probe': ['team', '--probe'],
  'two-lead': ['two-lead'], 'two-lead-probe': ['two-lead', '--probe'], 'team-same': ['team', '--same-model'],
  'team-wide': ['team', '--developers', '4'], 'multi-claude': ['solo', '--own-agents'],
  'multi-codex': ['solo', '--own-agents', '--solo-agent', 'codex'], 'multi-agy': ['solo', '--own-agents', '--solo-agent', 'agy'] };
// The tasks --iteration runs when none is named: those of them that exist.
const SMALL_SET = ['10', '14', '21'];
// How often the progress line on top of summary.md is brought up to date, and the exit code of a change to roll back.
const PROGRESS_MS = 15000, ROLL_BACK_CODE = 2;
const help = 'node scripts/mode-speed-check.mjs [<题号> ...] [--mode solo|team|solo-codex|two-lead|team-same|team-wide|multi-claude|multi-codex|multi-agy|both|full|leads|vendors] [--probe]'
  + ' [--repeat N] [--label <名字>] [--tasks <题目目录>]'
  + ' [--source-profile <真实配置目录>] [--out <汇总目录> [--resume]] [--app <Agentrix.exe>] [--compare-app <Agentrix.exe>] [--dry-run]\n'
  + 'node scripts/mode-speed-check.mjs --iteration --compare-app <上次接受的 Agentrix.exe> [--app <这次的 Agentrix.exe>] [<题号> ...] [--out <汇总目录> [--resume]]\n'
  + 'node scripts/mode-speed-check.mjs --report <批次目录> [--against <两版对比的批次目录>] [--out <目录>]\n'
  + 'node scripts/mode-speed-check.mjs --summarize <结果目录> [<结果目录> ...] [--label <名字>] [--out <汇总目录>]\n'
  + 'node scripts/mode-speed-check.mjs --compare <结果目录A> <结果目录B>';

// The task ids of a task folder: its sub-folders holding a prompt.md, in id order.
export function taskIds(dir) {
  let items;
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) { throw new Error('读不了题目目录 ' + dir + '：' + error.message); }
  return items.filter(item => item.isDirectory() && fs.existsSync(path.join(dir, item.name, 'prompt.md'))).map(item => item.name)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

function repeatCount(text) {
  if (!/^[1-9]\d*$/.test(text)) throw new Error('--repeat 要是正整数：' + text + '\n' + help);
  return Number(text);
}

export function options(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    mode: { type: 'string' }, iteration: { type: 'boolean' }, report: { type: 'boolean' }, against: { type: 'string' },
    repeat: { type: 'string' }, label: { type: 'string' }, tasks: { type: 'string' },
    'source-profile': { type: 'string' }, out: { type: 'string' }, resume: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, summarize: { type: 'boolean' },
    compare: { type: 'boolean' }, app: { type: 'string' }, probe: { type: 'boolean' }, 'compare-app': { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) return { help: true };
  const label = values.label ?? null, out = values.out ? path.resolve(values.out) : null;
  if ([values.summarize, values.compare, values.report, values.iteration].filter(Boolean).length > 1) throw new Error('--summarize、--compare、--report、--iteration 只能选一个\n' + help);
  if (values.against && !values.report) throw new Error('--against 要和 --report 一起用\n' + help);
  if (values.report) {
    if (positionals.length !== 1) throw new Error('--report 需要一个批次目录\n' + help);
    return { report: path.resolve(positionals[0]), against: values.against ? path.resolve(values.against) : null, out };
  }
  if (values.iteration && (!values['compare-app'] || values.mode !== undefined || values.repeat !== undefined || values.probe)) {
    throw new Error('--iteration 要带 --compare-app <上次接受的版本>；它只跑团队、次数固定，不能带 --mode、--repeat、--probe\n' + help);
  }
  if (values.compare) {
    if (positionals.length !== 2) throw new Error('--compare 需要两个结果目录\n' + help);
    return { compare: positionals.map(dir => path.resolve(dir)) };
  }
  if (values.summarize) {
    if (!positionals.length) throw new Error('--summarize 至少需要一个结果目录\n' + help);
    return { summarize: positionals.map(dir => path.resolve(dir)), label, out };
  }
  if (values.resume && !out) throw new Error('--resume 要和 --out <上次的汇总目录> 一起用\n' + help);
  const tasksDir = path.resolve(values.tasks ?? TASKS_DIR), known = taskIds(tasksDir);
  for (const id of positionals) if (!known.includes(id)) throw new Error('题目目录里没有题号 ' + id + '（有：' + known.join('、') + '）\n' + help);
  const mode = values.mode ?? (values.iteration ? 'team' : 'both');
  if (![...MODES, ...Object.keys(GROUPS)].includes(mode)) throw new Error('--mode 只能是 ' + [...MODES, ...Object.keys(GROUPS)].join('、') + '\n' + help);
  const modes = GROUPS[mode] ?? [mode], unnamed = values.iteration ? known.filter(id => SMALL_SET.includes(id)) : known;
  if (values.iteration && !positionals.length && !unnamed.length) throw new Error('题目目录里没有 ' + SMALL_SET.join('、') + '，请写题号\n' + help);
  if (values.probe && !modes.every(mode => PROBED.includes(mode))) throw new Error('--probe 只用于 --mode ' + PROBED.join('、') + '、leads\n' + help);
  // Two builds take turns: a round of A B and one of B A, unless --repeat says otherwise.
  const repeat = repeatCount(values.repeat ?? (values['compare-app'] ? '2' : mode === 'full' ? '3' : '1'));
  return { tasks: positionals.length ? [...new Set(positionals)] : unnamed, ...(values.iteration && { iteration: true }), modes: values.probe ? modes.map(mode => mode + '-probe') : modes,
    repeat, label, tasksDir, sourceProfile: values['source-profile'] ? path.resolve(values['source-profile']) : null,
    out, dryRun: !!values['dry-run'], ...(values.resume && { resume: true }), ...(values.app && { app: path.resolve(values.app) }),
    ...(values['compare-app'] && { compareApp: path.resolve(values['compare-app']) }) };
}

// The runs in order: task by task, each round of a task running its modes back to back in MODES order, a mode's two builds next to
// each other, in odd rounds and the reverse in even ones: A B, then B A.
export function schedule({ tasks, modes, repeat, sides = [null] }) {
  const order = MODES.filter(mode => modes.includes(mode)).flatMap(mode => sides.map(side => ({ mode, ...(side && { side }) })));
  return tasks.flatMap(task => Array.from({ length: repeat }, (_, index) => (index % 2 ? order.toReversed() : order)
    .map(item => ({ task, ...item, round: index + 1 }))).flat());
}

// The results folder bench/run.cjs announces in its first line: "[<mode>] 做题目录 <work>，结果目录 <results>".
export function announcedResults(output) {
  return output.match(/，结果目录 ([^\r\n]+)/)?.[1].trim() ?? null;
}

// A path as batch.json keeps it: relative to the repository when inside it, so the batch folder reads the same on another checkout.
const stored = dir => { const relative = path.relative(ROOT, dir); return relative.startsWith('..') || path.isAbsolute(relative) ? dir : relative.replaceAll('\\', '/'); };

// One `node bench/run.cjs`, its output shown as it comes; gives the results folder it wrote, or why there is none. `onTick` gets
// the results folder now and then while it runs.
function runOnce(runner, { task, mode }, opts, onTick) {
  const args = [runner, task, ...RUN_ARGS[mode], '--tasks', opts.tasksDir, ...opts.sourceProfile ? ['--source-profile', opts.sourceProfile] : [],
    ...opts.app ? ['--app', opts.app] : [], ...opts.dryRun ? ['--dry-run'] : [], ...opts.seed === undefined ? [] : ['--seed', String(opts.seed)]];
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    const timer = setInterval(() => onTick(announcedResults(output)), PROGRESS_MS);
    child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk); });
    child.on('error', error => { clearInterval(timer); resolve({ dir: null, error: 'bench/run.cjs 没有启动：' + error.message }); });
    child.on('close', code => {
      clearInterval(timer);
      const dir = announcedResults(output);
      resolve(dir ? { dir: stored(dir), exitCode: code } : { dir: null, exitCode: code, error: 'bench/run.cjs 没有给出结果目录，退出码 ' + code });
    });
  });
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

function outDir(out) {
  const dir = out ?? path.join(ROOT, '.test-output', 'mode-speed', stamp());
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// batch.json lists the runs; summary.md, and report.md where the batch has a rule, are rewritten from their results.json after
// each, so a stopped batch keeps what it measured.
function writeBatch(dir, batch) {
  writeFileAtomic(path.join(dir, 'batch.json'), JSON.stringify(batch, null, 2) + '\n');
  const group = readGroup(dir, { root: ROOT }), summary = summaryMarkdown(group);
  writeFileAtomic(path.join(dir, 'summary.md'), summary);
  if (group.rule) writeFileAtomic(path.join(dir, 'report.md'), reportPage(group));
  return summary;
}

// Keeps the first line of summary.md on what the batch is doing, and prints it when the run enters another stage.
function progressWriter(dir, summary, { nth, total, spec, left }) {
  const finished = readGroup(dir, { root: ROOT }).runs, modeName = (MODE_NAMES[spec.mode] ?? spec.mode) + (spec.side ? '（软件 ' + spec.side + '）' : '');
  let said = null;
  return resultsDir => {
    // The run may be writing its file, or a viewer holding the summary; the next tick writes the line.
    try {
      const live = resultsDir ? JSON.parse(fs.readFileSync(path.join(resultsDir, 'results.json'), 'utf8')) : null;
      const line = progressLine({ nth, total, spec, modeName, live, finished, left }), doing = JSON.stringify(live?.progress ?? null);
      writeFileAtomic(path.join(dir, 'summary.md'), line + '\n\n' + summary);
      if (doing !== said) console.log('[批量] ' + line);
      said = doing;
    } catch {}
  };
}

// A task whose grade.json says time: false is compared on points only.
function isTimed(tasksDir, task) {
  const file = path.join(tasksDir, task, 'grade.json');
  return !fs.existsSync(file) || readGrade(file).time !== false;
}

// The rule a batch is judged by; null for one that holds no two sides to judge, and for a dry run.
function batchRule({ tasks, modes, repeat, tasksDir, compareApp, iteration, dryRun }) {
  const common = { tasks, timeTasks: tasks.filter(task => isTimed(tasksDir, task)), runs: repeat };
  if (dryRun) return null;
  if (compareApp) return modes.length === 1 ? makeRule({ ...common, kind: iteration ? 'iteration' : 'builds', by: 'side', base: 'B', candidate: 'A', mode: modes[0] }) : null;
  return modes.includes('solo') && modes.includes('team')
    ? makeRule({ ...common, kind: 'modes', by: 'mode', base: 'solo', candidate: 'team', beside: modes.filter(mode => mode === 'solo-codex') }) : null;
}

// The runs of the batch a --resume continues: those that wrote a result stay, one that was cut off (still `running`, or no
// results.json) is dropped. A run that ended in an error, or is void, stays listed and is run again. A comparison goes on only with its own two
// builds: runs of a third one under A or B would be taken for that side's.
function resumedRuns(dir, sides) {
  const file = path.join(dir, 'batch.json');
  if (!fs.existsSync(file)) throw new Error('没有可以续跑的批次：' + file);
  const { runs, sides: before, rule = null, seed, taskHashes } = JSON.parse(fs.readFileSync(file, 'utf8')), rows = readGroup(dir, { root: ROOT }).runs;
  if (sidesText(before) !== sidesText(sides)) throw new Error('续跑要用上次的软件。上次：' + sidesText(before) + '；这次：' + sidesText(sides));
  return { rule, fixed: { seed, taskHashes }, kept: runs.map((run, index) => ({ run, status: rows[index].status, voided: rows[index].voided, app: rows[index].app }))
    .filter(({ run, status }) => run.dir && status !== 'running') };
}

// A resumed batch is judged by the rule it began with, or by none; a request that would change that rule is refused.
function resumedRule(before, wanted) {
  if (before && !sameRule(before, wanted)) {
    throw new Error(`续跑不能改规则：这批定的是题 ${before.tasks.join('、')}，每边 ${before.runs} 次。请用同样的题号、模式和次数，或换一个 --out`);
  }
  return before;
}

// Refuses a task whose files are not those the batch began with: its runs would not be of one task.
function checkTask(taskHashes, tasksDir, task) {
  if (taskHashes?.[task] && taskHashes[task] !== hashTask(path.join(tasksDir, task))) {
    throw new Error(`题 ${task} 的文件和这批第一次运行之前定下的不一样，不能接着跑。请改回原来的文件，或换一个 --out 重新开一批`);
  }
}

// What stands in batch.json before the first run: the seed its runs' grading seeds are made from and a hash of each task's files.
// A resumed batch keeps both, a task new to it adding its own hash; one made before they were stored goes on without them.
function fixedAtStart(before, { tasks, tasksDir }) {
  if (before && !before.taskHashes) return {};
  for (const task of tasks) checkTask(before?.taskHashes, tasksDir, task);
  return { seed: before?.seed ?? drawSeed(), taskHashes: { ...Object.fromEntries(tasks.map(task => [task, hashTask(path.join(tasksDir, task))])), ...before?.taskHashes } };
}

// Runs of other software stay in the batch a --resume continues; saying so before the first new run lets the owner stop it.
function warnOtherSoftware(kept, program) {
  const now = programText(program), others = kept.map(({ app }) => programText(app)).filter(text => text !== now);
  if (others.length) console.error(`注意：这次测的是 ${now}，已有的 ${others.length} 次测的是 ${[...new Set(others)].join('；')}，两者不是同一个软件`);
}

const keyOf = ({ task, mode, side, round }) => [task, mode, side ?? '', round].join(' ');

// Runs `specs` one after another, each listed in the batch as it ends; gives the last summary.
async function runSpecs({ dir, batch, runner, opts, program, sides }, specs, summary) {
  const due = new Set(specs.map(keyOf)), before = new Set(batch.runs.map(keyOf).filter(key => !due.has(key))).size, total = before + specs.length;
  for (const [index, spec] of specs.entries()) {
    checkTask(batch.taskHashes, opts.tasksDir, spec.task);
    console.log(`[批量] 题 ${spec.task} ${spec.mode}${spec.side ? ' 软件 ' + spec.side : ''} 第 ${spec.round} 次`);
    const app = spec.side === 'B' ? opts.compareApp : opts.app, onTick = progressWriter(dir, summary, { nth: before + index + 1, total, spec, left: specs.slice(index + 1) });
    const seed = batch.seed === undefined ? undefined : gradingSeed(batch.seed, spec.task, spec.round);
    onTick(null);
    batch.runs.push({ ...spec, app: sides?.[spec.side] ?? program, ...await runOnce(runner, spec, { ...opts, app, seed }, onTick) });
    summary = writeBatch(dir, batch);
  }
  return summary;
}

export async function runBatch(opts, { runner = RUNNER } = {}) {
  const program = programOf(opts.app), sides = opts.compareApp ? { A: program, B: programOf(opts.compareApp) } : null;
  const wanted = batchRule(opts), { kept, rule: before, fixed } = opts.resume ? resumedRuns(opts.out, sides) : { kept: [], rule: wanted };
  const rule = opts.resume ? resumedRule(before, wanted) : wanted, start = fixedAtStart(fixed, opts), dir = outDir(opts.out);
  const measured = new Set(kept.filter(({ status, voided }) => status !== 'error' && !voided).map(({ run }) => keyOf(run)));
  const batch = { format: 'mode-speed-batch', label: opts.label, createdAt: new Date().toISOString(), app: program, ...(sides && { sides }), ...(rule && { rule }), ...start,
    settings: { tasks: opts.tasks, modes: opts.modes, repeat: opts.repeat, dryRun: opts.dryRun }, runs: kept.map(({ run }) => run) };
  console.log('汇总目录 ' + stored(dir) + '，测的软件：' + (sides ? sidesText(sides) : programText(program)));
  if (!sides) warnOtherSoftware(kept, program);
  let summary = writeBatch(dir, batch);
  const planned = rounds => schedule({ ...opts, repeat: rounds, sides: sides ? Object.keys(sides) : undefined }).filter(item => !measured.has(keyOf(item)));
  const place = { dir, batch, runner, opts, program, sides }, decide = () => rule?.kind === 'iteration' ? decideIteration(rule, readGroup(dir, { root: ROOT }).runs) : null;
  summary = await runSpecs(place, planned(opts.repeat), summary);
  let decision = decide();
  if (decision?.decision === 'again' || decision?.decision === 'incomplete' && decision.batches === 2) {
    summary = await runSpecs(place, planned(opts.repeat * 2).filter(item => item.round > opts.repeat), summary);
    decision = decide();
  }
  const passed = opts.dryRun ? 'dry-run-ok' : 'done', rows = readGroup(dir, { root: ROOT }).runs;
  return { dir, summary, ok: rows.every(run => run.status === passed && !run.voided), ...(decision && { decision: decision.decision }) };
}

// A batch folder from runs measured earlier, for --compare: batch.json lists the given folders' runs by results folder.
export function summarize(opts) {
  const group = readGroups(opts.summarize, { root: ROOT, label: opts.label });
  const dir = outDir(opts.out);
  const runs = group.runs.map(run => ({ task: run.task, mode: run.mode, ...(run.side && { side: run.side }), app: run.app,
    dir: run.dir && stored(run.dir), ...run.dir ? {} : { error: run.error } }));
  return { dir, summary: writeBatch(dir, { format: 'mode-speed-batch', label: group.label, createdAt: new Date().toISOString(),
    ...(group.sides && { sides: group.sides }), runs }) };
}

// The one-page report of a batch, written as report.md into `out` or the batch's own folder.
export function writeReport({ report, against, out }) {
  const page = reportPage(readGroup(report, { root: ROOT }), against && readGroup(against, { root: ROOT })), dir = out ?? report;
  if (!page) throw new Error('这个目录里没有可以对比的两边（单兵和团队，或两个软件）：' + report);
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(path.join(dir, 'report.md'), page);
  return { page, file: path.join(dir, 'report.md') };
}

async function main() {
  const opts = options(process.argv.slice(2));
  if (opts.help) console.log(help);
  else if (opts.report) {
    const { page, file } = writeReport(opts);
    console.log(page + '\n报告已写到 ' + stored(file));
  } else if (opts.compare) console.log(compareTable(...opts.compare.map(dir => readGroup(dir, { root: ROOT }))));
  else {
    const done = opts.summarize ? summarize(opts) : await runBatch(opts);
    console.log(done.summary + '\n汇总已写到 ' + stored(path.join(done.dir, 'summary.md')));
    if (done.ok === false) process.exitCode = 1;
    if (fs.existsSync(path.join(done.dir, 'report.md'))) console.log('一页报告：' + stored(path.join(done.dir, 'report.md')));
    if (done.decision) console.log(/^.*/.exec(fs.readFileSync(path.join(done.dir, 'report.md'), 'utf8'))[0]);
    if (done.decision === 'roll-back') process.exitCode = ROLL_BACK_CODE;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
