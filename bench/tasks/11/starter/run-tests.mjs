// Runs each sub-project's own `npm test` in its folder, one after another, and prints one combined summary.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PARTS = ['task-a', 'task-b', 'task-c', 'task-d'];

// The passed and failed counts from the test runner's own summary lines; null when it printed none.
function readCounts(output) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '');
  const [passed, failed] = ['pass', 'fail'].map(word => text.match(new RegExp(`^\\s*(?:ℹ|#) ${word} (\\d+)\\s*$`, 'm'))?.[1]);
  return passed === undefined || failed === undefined ? null : { passed: Number(passed), failed: Number(failed) };
}

function runPart(part) {
  const run = spawnSync('npm test', { cwd: path.join(ROOT, part), shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const output = (run.stdout ?? '') + (run.stderr ?? '') + (run.error ? run.error.message + '\n' : '');
  for (const line of output.trimEnd().split(/\r?\n/)) console.log(`${part} | ${line}`);
  return { part, exitCode: run.status, counts: readCounts(output) };
}

const results = PARTS.map(runPart);
console.log('');
for (const { part, exitCode, counts } of results) {
  console.log(`${part}: ` + (counts ? `pass ${counts.passed}, fail ${counts.failed}` : 'no test summary') + ` (exit ${exitCode})`);
}
// One total only when every sub-project reported its counts: a missing one would make the total wrong.
if (results.every(result => result.counts)) {
  const total = key => results.reduce((sum, result) => sum + result.counts[key], 0);
  console.log(`ℹ pass ${total('passed')}\nℹ fail ${total('failed')}`);
}
process.exitCode = results.every(result => result.exitCode === 0) ? 0 : 1;
