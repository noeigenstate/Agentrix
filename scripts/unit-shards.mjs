import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// The Windows workflow runs the files of `npm test` in several jobs ("parts") at once. Every job computes the same split
// from the same commit, so the parts need no shared state and each file belongs to exactly one of them.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const shardCount = 3;

// Seconds measured in CI run 52355771563. They only balance the parts: a file missing here is estimated from its size,
// and a name that no longer exists is ignored, so the table never decides whether a file runs.
const measured = {
  dispatch: 265, 'room-host': 134, 'native-session-ui': 106, 'memory-dispatch': 78, 'room-start-failures': 69,
  'memory-backup': 66, 'room-ssh-send': 54, 'memory-ipc': 51, 'lab-oss': 51, 'hidden-terminal-draw': 44,
  'native-worker-claude': 42, 'affected-tests': 40, 'git-status-switch': 39, 'lab-sandbox-win32': 39, 'room-ssh-restart': 39,
  'dispatch-scope': 37, 'memory-db': 37, 'ui-style-fixes': 35, 'guide-tour-shade': 35, 'res-dispatch': 34, 'dispatch-team': 33,
  'memory-role-tools': 28, 'memory-team-governance': 25, 'dispatch-memory-lock': 25, 'dispatch-interventions': 25,
  'project-git': 24, 'role-tools': 24, 'dispatch-inbox': 24, 'close-roles': 23, 'inbox-close': 22, 'risk-checks': 21,
  'reading-paths-speed': 21, 'cross-cli-main-wiring': 20,
};
const startSeconds = 0.35;
const secondsPerByte = 0.0958 / 1024;
// Part 1 also runs the offline real-CLI contract, before its tests.
const contractSeconds = 173;
const latencyHelper = /\brequire\(['"]\.\/helpers\/latency-budget\.cjs['"]\)/;

// `npm test` stays the one definition of what runs: its setup commands, its files and its concurrency.
export function testCommand(script) {
  const commands = script.split(' && ').map(command => command.split(' '));
  const [node, flag, concurrency, pattern, ...rest] = commands.pop();
  const limit = /^--test-concurrency=(\d+)$/.exec(concurrency)?.[1];
  if (node !== 'node' || flag !== '--test' || !limit || !pattern || rest.length || commands.some(([command]) => command !== 'node')) {
    throw new Error('Unsupported npm test command; update scripts/unit-shards.mjs with it.');
  }
  return { setup: commands.map(([, ...args]) => args), concurrency: Number(limit), pattern };
}

export function readTests(cwd = root) {
  const command = testCommand(JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).scripts.test);
  const tests = fs.globSync(command.pattern, { cwd }).map(name => {
    const file = name.replaceAll('\\', '/');
    // Node reads a listed name as a pattern: `b[1].test.cjs` would match nothing, and its part would pass without it.
    if (!/^[\w./-]+$/.test(file)) throw new Error(`Rename ${file}: a test file name may hold only letters, digits, . _ and -.`);
    const text = fs.readFileSync(path.join(cwd, file), 'utf8');
    const seconds = measured[path.posix.basename(file, '.test.cjs')] ?? startSeconds + Buffer.byteLength(text) * secondsPerByte;
    return { file, seconds, latency: latencyHelper.test(text) };
  });
  if (!tests.length) throw new Error('No test files found.');
  return { ...command, tests };
}

// Longest first onto the least loaded part. The latency files stay together: they run one at a time, with nothing beside them.
export function partition(tests, concurrency) {
  const latency = tests.filter(test => test.latency);
  const groups = tests.filter(test => !test.latency).map(test => ({ files: [test.file], seconds: test.seconds / concurrency }));
  if (latency.length) groups.push({ files: latency.map(test => test.file), seconds: latency.reduce((sum, test) => sum + test.seconds, 0), latency: true });
  groups.sort((a, b) => b.seconds - a.seconds || (a.files[0] < b.files[0] ? -1 : 1));
  const parts = Array.from({ length: shardCount }, (_, index) => ({ latency: [], files: [], seconds: index ? 0 : contractSeconds }));
  for (const group of groups) {
    const part = parts.reduce((least, item) => item.seconds < least.seconds ? item : least);
    part[group.latency ? 'latency' : 'files'].push(...group.files);
    part.seconds += group.seconds;
  }
  for (const part of parts) { part.latency.sort(); part.files.sort(); }
  return parts;
}

// The split is always that of all files. A selective run only leaves files out of its part: the jobs may hold different
// plans (a newer baseline appeared between them), and splitting the selection itself could then drop a file from all.
export function partCommands(part, { setup, concurrency }, selected = null) {
  const keep = files => selected ? files.filter(file => selected.has(file)) : files;
  const runs = [[keep(part.latency), 1], [keep(part.files), concurrency]].filter(([files]) => files.length)
    .map(([files, limit]) => ['--test', `--test-concurrency=${limit}`, ...files]);
  return { setup: runs.length ? setup : [], runs };
}

export function parseOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].slice(2);
    if (!['--part', '--plan'].includes(args[i]) || !args[i + 1] || Object.hasOwn(options, key)) throw new Error(`Invalid option: ${args[i]}`);
    options[key] = args[i + 1];
  }
  if (!/^\d+$/.test(options.part ?? '') || options.part < 1 || options.part > shardCount) throw new Error(`--part must be 1 to ${shardCount}.`);
  return { part: Number(options.part), plan: options.plan };
}

export function main(args = process.argv.slice(2), execute = spawnSync) {
  const options = parseOptions(args), suite = readTests();
  let selected = null;
  if (options.plan) {
    const { unit } = JSON.parse(fs.readFileSync(options.plan, 'utf8')), known = new Set(suite.tests.map(test => test.file));
    if (!Array.isArray(unit) || unit.some(file => !known.has(file))) throw new Error('Plan contains unknown tests');
    selected = new Set(unit);
  }
  const { setup, runs } = partCommands(partition(suite.tests, suite.concurrency)[options.part - 1], suite, selected);
  const run = argv => {
    const result = execute(process.execPath, argv, { cwd: root, stdio: 'inherit', windowsHide: true });
    if (result.error) throw result.error;
    return result.status ?? 1;
  };
  console.log(`Part ${options.part} of ${shardCount}: ${runs.map(([, limit, ...files]) => `${files.length} files at ${limit.slice(2)}`).join(', ') || 'no selected files'}`);
  for (const argv of setup) {
    const status = run(argv);
    if (status) return status;
  }
  // Both groups run even when the first fails, so one round reports every failure.
  return runs.map(run).find(status => status !== 0) ?? 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
