// Runs the bench/tasks questions in solo mode (conductor mode off) and team mode (on) in a batch, one `node bench/run.cjs <task> <mode>`
// at a time, so each run is set up, measured and recorded exactly as a single bench run (isolated profile, the four run settings
// and team template copied read-only from the real profile, the same results.json). This script only orders the runs, lists
// their results folders in batch.json and writes summary.md; with --compare-app it alternates two builds on each task.
// It also summarizes and compares runs bench/run.cjs wrote before.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { programOf, programText } from '../bench/lib/program.cjs';
import atomicWrite from '../electron/atomic-write.cjs';
import { compareTable, readGroup, readGroups, sidesText, summaryMarkdown } from './mode-speed-check-report.mjs';

const { writeFileAtomic } = atomicWrite;
export const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
export const RUNNER = path.join(ROOT, 'bench', 'run.cjs');
const TASKS_DIR = path.join(ROOT, 'bench', 'tasks');
const MODES = ['solo', 'team', 'team-probe', 'two-lead', 'two-lead-probe', 'team-same', 'team-wide', 'multi-claude', 'multi-codex', 'multi-agy'];
// The modes --probe puts questions in, each then the mode <name>-probe.
const PROBED = ['team', 'two-lead'];
// The --mode names that run several modes: both is solo and team, leads one lead and two positions, vendors each CLI with its own sub-agents.
const GROUPS = { both: ['solo', 'team'], leads: ['team', 'two-lead'], vendors: ['multi-claude', 'multi-codex', 'multi-agy'] };
// The bench/run.cjs arguments of a mode: team-same is the team with its builder seats on the orchestrator's model,
// two-lead the team with its lead split into Researcher and Engineering Manager, <mode>-probe with the owner's questions in between,
// team-wide the team with four developer seats, multi-<CLI> a solo lead on that CLI working with its own sub-agents.
const RUN_ARGS = { solo: ['solo'], team: ['team'], 'team-probe': ['team', '--probe'],
  'two-lead': ['two-lead'], 'two-lead-probe': ['two-lead', '--probe'], 'team-same': ['team', '--same-model'],
  'team-wide': ['team', '--developers', '4'], 'multi-claude': ['solo', '--own-agents'],
  'multi-codex': ['solo', '--own-agents', '--solo-agent', 'codex'], 'multi-agy': ['solo', '--own-agents', '--solo-agent', 'agy'] };
const help = 'node scripts/mode-speed-check.mjs [<题号> ...] [--mode solo|team|two-lead|team-same|team-wide|multi-claude|multi-codex|multi-agy|both|leads|vendors] [--probe]'
  + ' [--repeat N] [--label <名字>] [--tasks <题目目录>]'
  + ' [--source-profile <真实配置目录>] [--out <汇总目录> [--resume]] [--app <Agentrix.exe>] [--compare-app <Agentrix.exe>] [--dry-run]\n'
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
    mode: { type: 'string', default: 'both' }, repeat: { type: 'string' }, label: { type: 'string' }, tasks: { type: 'string' },
    'source-profile': { type: 'string' }, out: { type: 'string' }, resume: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, summarize: { type: 'boolean' },
    compare: { type: 'boolean' }, app: { type: 'string' }, probe: { type: 'boolean' }, 'compare-app': { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) return { help: true };
  const label = values.label ?? null, out = values.out ? path.resolve(values.out) : null;
  if (values.summarize && values.compare) throw new Error('--summarize 和 --compare 只能选一个\n' + help);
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
  if (![...MODES, ...Object.keys(GROUPS)].includes(values.mode)) throw new Error('--mode 只能是 ' + [...MODES, ...Object.keys(GROUPS)].join('、') + '\n' + help);
  const modes = GROUPS[values.mode] ?? [values.mode];
  if (values.probe && !modes.every(mode => PROBED.includes(mode))) throw new Error('--probe 只用于 --mode ' + PROBED.join('、') + '、leads\n' + help);
  // Two builds take turns: a round of A B and one of B A, unless --repeat says otherwise.
  const repeat = repeatCount(values.repeat ?? (values['compare-app'] ? '2' : '1'));
  return { tasks: positionals.length ? [...new Set(positionals)] : known, modes: values.probe ? modes.map(mode => mode + '-probe') : modes,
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

// One `node bench/run.cjs`, its output shown as it comes; gives the results folder it wrote, or why there is none.
function runOnce(runner, { task, mode }, opts) {
  const args = [runner, task, ...RUN_ARGS[mode], '--tasks', opts.tasksDir, ...opts.sourceProfile ? ['--source-profile', opts.sourceProfile] : [],
    ...opts.app ? ['--app', opts.app] : [], ...opts.dryRun ? ['--dry-run'] : []];
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk); });
    child.on('error', error => resolve({ dir: null, error: 'bench/run.cjs 没有启动：' + error.message }));
    child.on('close', code => {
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

// batch.json lists the runs; summary.md is rewritten from their results.json after each, so a stopped batch keeps what it measured.
function writeBatch(dir, batch) {
  writeFileAtomic(path.join(dir, 'batch.json'), JSON.stringify(batch, null, 2) + '\n');
  const summary = summaryMarkdown(readGroup(dir, { root: ROOT }));
  writeFileAtomic(path.join(dir, 'summary.md'), summary);
  return summary;
}

// The runs of the batch a --resume continues: those that wrote a result stay, one that was cut off (still `running`, or no
// results.json) is dropped. A run that ended in an error stays listed and is run again. A comparison goes on only with its own two
// builds: runs of a third one under A or B would be taken for that side's.
function resumedRuns(dir, sides) {
  const file = path.join(dir, 'batch.json');
  if (!fs.existsSync(file)) throw new Error('没有可以续跑的批次：' + file);
  const { runs, sides: before } = JSON.parse(fs.readFileSync(file, 'utf8')), rows = readGroup(dir, { root: ROOT }).runs;
  if (sidesText(before) !== sidesText(sides)) throw new Error('续跑要用上次的软件。上次：' + sidesText(before) + '；这次：' + sidesText(sides));
  return runs.map((run, index) => ({ run, status: rows[index].status, app: rows[index].app })).filter(({ run, status }) => run.dir && status !== 'running');
}

// Runs of other software stay in the batch a --resume continues; saying so before the first new run lets the owner stop it.
function warnOtherSoftware(kept, program) {
  const now = programText(program), others = kept.map(({ app }) => programText(app)).filter(text => text !== now);
  if (others.length) console.error(`注意：这次测的是 ${now}，已有的 ${others.length} 次测的是 ${[...new Set(others)].join('；')}，两者不是同一个软件`);
}

export async function runBatch(opts, { runner = RUNNER } = {}) {
  const program = programOf(opts.app), sides = opts.compareApp ? { A: program, B: programOf(opts.compareApp) } : null;
  const kept = opts.resume ? resumedRuns(opts.out, sides) : [], dir = outDir(opts.out);
  const key = ({ task, mode, side, round }) => [task, mode, side ?? '', round].join(' ');
  const measured = new Set(kept.filter(({ status }) => status !== 'error').map(({ run }) => key(run)));
  const batch = { format: 'mode-speed-batch', label: opts.label, createdAt: new Date().toISOString(), app: program, ...(sides && { sides }),
    settings: { tasks: opts.tasks, modes: opts.modes, repeat: opts.repeat, dryRun: opts.dryRun }, runs: kept.map(({ run }) => run) };
  console.log('汇总目录 ' + stored(dir) + '，测的软件：' + (sides ? sidesText(sides) : programText(program)));
  if (!sides) warnOtherSoftware(kept, program);
  let summary = writeBatch(dir, batch);
  for (const spec of schedule({ ...opts, sides: sides ? Object.keys(sides) : undefined }).filter(item => !measured.has(key(item)))) {
    console.log(`[批量] 题 ${spec.task} ${spec.mode}${spec.side ? ' 软件 ' + spec.side : ''} 第 ${spec.round} 次`);
    const app = spec.side === 'B' ? opts.compareApp : opts.app;
    batch.runs.push({ ...spec, app: sides?.[spec.side] ?? program, ...await runOnce(runner, spec, { ...opts, app }) });
    summary = writeBatch(dir, batch);
  }
  const passed = opts.dryRun ? 'dry-run-ok' : 'done';
  return { dir, summary, ok: readGroup(dir, { root: ROOT }).runs.every(run => run.status === passed) };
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

async function main() {
  const opts = options(process.argv.slice(2));
  if (opts.help) console.log(help);
  else if (opts.compare) console.log(compareTable(...opts.compare.map(dir => readGroup(dir, { root: ROOT }))));
  else {
    const done = opts.summarize ? summarize(opts) : await runBatch(opts);
    console.log(done.summary + '\n汇总已写到 ' + stored(path.join(done.dir, 'summary.md')));
    if (done.ok === false) process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
