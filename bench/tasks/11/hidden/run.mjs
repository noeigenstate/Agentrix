// Runs each sub-project's acceptance tests against that sub-project, one after another, and prints one combined summary.
// hidden/<part>/ is copied in as <part>/hidden/, where the tests' ../ imports and the working folder expect it, and
// removed again afterwards.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const PARTS = fs.readdirSync(HERE, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();

// The passed and failed counts from the test runner's own summary lines; null when it printed none.
function readCounts(output) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '');
  const [passed, failed] = ['pass', 'fail'].map(word => text.match(new RegExp(`^\\s*(?:ℹ|#) ${word} (\\d+)\\s*$`, 'm'))?.[1]);
  return passed === undefined || failed === undefined ? null : { passed: Number(passed), failed: Number(failed) };
}

function runPart(part) {
  const cwd = path.join(ROOT, part);
  const copy = path.join(cwd, 'hidden');
  fs.cpSync(path.join(HERE, part), copy, { recursive: true });
  try {
    const run = spawnSync(process.execPath, ['--test', 'hidden/acceptance.test.js'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const output = (run.stdout ?? '') + (run.stderr ?? '') + (run.error ? run.error.message + '\n' : '');
    for (const line of output.trimEnd().split(/\r?\n/)) console.log(`${part} | ${line}`);
    return { part, exitCode: run.status, counts: readCounts(output) };
  } finally {
    fs.rmSync(copy, { recursive: true, force: true, maxRetries: 5 });
  }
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
process.exitCode = results.length > 0 && results.every(result => result.exitCode === 0) ? 0 : 1;
