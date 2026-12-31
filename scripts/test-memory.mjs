// Runs only the test files whose last pass is no longer proven: node scripts/test-memory.mjs [--all] [--list] [files…]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import policy from './clipboard-policy.cjs';
import { root as repoRoot, runCommands } from './affected-tests.mjs';
import { RUNNER_ARGS, changedBetween, createKeys, decide, loadMemory, saveMemory, snapshot } from './lib/test-memory.mjs';

const reporter = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'test-memory.mjs')).href;
// A pane's own team and home must not reach the tests.
const CLEARED = ['AGENTRIX_BOOTSTRAP', 'AGENTRIX_SEATS', 'AGENTRIX_SHIMS', 'AGENTRIX_SHIM_NODE', 'AGENTRIX_DISPATCH_DEPTH', 'HOME'];
// Windows refuses a command line over 32767 characters; the full list of files is longer.
const LINE = 24000;

export function parseOptions(args, root, cwd = process.cwd()) {
  const flags = args.filter(arg => arg.startsWith('--')), unknown = flags.find(flag => !['--all', '--list'].includes(flag));
  if (unknown) throw new Error(`Invalid option: ${unknown}. Usage: node scripts/test-memory.mjs [--all] [--list] [files…]`);
  const tests = fs.globSync('tests/*.test.cjs', { cwd: root }).map(file => file.replaceAll('\\', '/')).sort();
  // Node reads a listed name as a pattern: a name with brackets would match nothing and pass.
  const odd = tests.find(file => !/^[\w./-]+$/.test(file));
  if (odd) throw new Error(`Rename ${odd}: a test file name may hold only letters, digits, . _ and -.`);
  const named = args.filter(arg => !arg.startsWith('--')).map(arg => {
    const file = path.relative(root, path.resolve(cwd, arg)).replaceAll('\\', '/');
    if (!tests.includes(file)) throw new Error(`Not a test file of tests/*.test.cjs: ${arg}`);
    return file;
  });
  return { all: flags.includes('--all'), list: flags.includes('--list'), tests, chosen: named.length ? [...new Set(named)].sort() : tests };
}

export function batches(files, limit = LINE) {
  const result = [];
  let length = Infinity;
  for (const file of files) {
    if (length + file.length + 1 > limit) { result.push([]); length = 0; }
    result.at(-1).push(file);
    length += file.length + 1;
  }
  return result;
}

function runBatch(root, env, files) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-test-memory-')), output = path.join(folder, 'passed.jsonl');
  try {
    const { status, error } = spawnSync(process.execPath, [...RUNNER_ARGS, '--test-reporter=spec', '--test-reporter-destination=stdout',
      `--test-reporter=${reporter}`, `--test-reporter-destination=${output}`, ...files], { cwd: root, env, stdio: 'inherit', windowsHide: true });
    if (error) throw error;
    const lines = fs.existsSync(output) ? fs.readFileSync(output, 'utf8').split('\n').filter(Boolean) : [];
    return { status: status ?? 1, passed: new Set(lines.map(line => path.relative(root, JSON.parse(line)).replaceAll('\\', '/'))) };
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

// The batch's files that passed on inputs that stood still, each with its record.
function proven(root, project, keys, passed) {
  if (!passed.length) return [];
  const after = snapshot(root), changed = changedBetween(project, after);
  // Another set of source files can change what an import finds, and with it every list of dependencies.
  if (changed.some(file => /\.(?:[cm]?js|tsx?)$/.test(file) && project.files.has(file) !== after.files.has(file))) return [];
  const still = !changed.length && project.state === after.state;
  return passed.flatMap(test => {
    const { key, files, always } = keys.keyOf(test);
    if (always || (files ? changed.some(file => files.has(file)) : !still)) return [];
    return [[test, { key, tree: still ? keys.tree : key, ...(files && { files: files.size }) }]];
  });
}

function read(root, env) {
  try {
    const project = snapshot(root);
    return { project, keys: createKeys(root, env, project) };
  } catch (error) {
    console.error(`Nothing can be remembered, every file runs: ${error.message}`);
    return null;
  }
}

function setUp(root, env, commands) {
  for (const args of commands) {
    const { status, error } = spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
    if (error) throw error;
    if (status !== 0) return status ?? 1;
  }
  return 0;
}

// `setup` is what `npm test` builds before its tests, from the same place as the selective runner.
export function main(args = process.argv.slice(2), { root = repoRoot, env = process.env, setup } = {}) {
  const { all, list, tests, chosen } = parseOptions(args, root);
  const testEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !CLEARED.includes(process.platform === 'win32' ? name.toUpperCase() : name)));
  const builds = setup ?? runCommands({ unit: chosen }, null, { kind: 'unit' }).slice(0, -1).map(command => command.args);
  const failed = list || !chosen.length ? 0 : setUp(root, testEnv, builds);
  if (failed) return failed;
  const actions = policy.githubActions(env), now = actions ? null : read(root, testEnv), memory = now ? loadMemory(root) : {};
  const plan = chosen.map(test => ({ test, ...(actions ? { run: true, why: 'GitHub Actions runs everything' }
    : !now ? { run: true, why: 'the project files could not be read' }
      : all ? { run: true, why: '--all' } : decide(test, memory[test], now.keys)) }));
  const files = plan.filter(({ run }) => run).map(({ test }) => test);
  if (list) for (const { test, run, why } of plan) console.log(`${run ? 'run       ' : 'remembered'} ${test}: ${why}`);
  console.log(`${files.length} test file(s) to run, ${plan.length - files.length} remembered.`);
  if (list) return 0;
  // What is still proven is proven for the project as it stands now: the next run needs no dependency list for it.
  const stale = now ? plan.filter(({ test, run }) => !run && memory[test].tree !== now.keys.tree) : [];
  for (const { test } of stale) memory[test].tree = now.keys.tree;
  if (stale.length) saveMemory(root, memory);
  let exit = 0;
  for (const batch of batches(files)) {
    const { status, passed } = runBatch(root, testEnv, batch);
    exit ||= status;
    if (!now) continue;
    const records = Object.fromEntries(proven(root, now.project, now.keys, batch.filter(test => passed.has(test))));
    const kept = Object.entries(loadMemory(root)).filter(([test]) => tests.includes(test) && !batch.includes(test));
    saveMemory(root, { ...Object.fromEntries(kept), ...records });
  }
  return exit;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
