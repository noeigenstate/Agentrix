// Grading: the hidden tests copied into the project's hidden/ folder, the task's command run at the project root,
// and the passed and failed counts read from the test runner's own summary. Counts it cannot read stay unknown.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { copyTree } = require('./project.cjs');
const { SEED_ENV, withoutSeed } = require('./seed.cjs');

const SELF_TEST = 'npm test';

// Summary lines of the runners a task may use: node --test (spec and TAP reporters), pytest, Jest and Vitest.
const SUMMARIES = [
  output => [/^\s*(?:ℹ|#) pass (\d+)\s*$/m, /^\s*(?:ℹ|#) fail (\d+)\s*$/m].map(pattern => output.match(pattern)?.[1]),
  output => {
    const line = output.split(/\r?\n/).reverse().find(text => /=+ .*\b(passed|failed|error)\b.* in [\d.]+s/.test(text));
    return line ? [/(\d+) passed/, /(\d+) failed/].map(pattern => line.match(pattern)?.[1] ?? '0') : [];
  },
  output => {
    const line = output.match(/^\s*Tests:?\s+(.+)$/m)?.[1];
    return line && /passed|failed/.test(line) ? [/(\d+) passed/, /(\d+) failed/].map(pattern => line.match(pattern)?.[1] ?? '0') : [];
  },
];

function countTests(output) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '');
  for (const read of SUMMARIES) {
    const [passed, failed] = read(text);
    if (passed !== undefined && failed !== undefined) return { passed: Number(passed), failed: Number(failed) };
  }
  return { passed: null, failed: null };
}

// A test command's environment: this computer's, without the variables of an Agentrix or Claude Code session, and with the
// seed only where one is given.
function testEnv(seed) {
  const env = Object.entries(withoutSeed(process.env)).filter(([key]) => !/^(AGENTRIX_|CLAUDECODE$|CLAUDE_CODE_)/i.test(key));
  return { ...Object.fromEntries(env), ...(seed !== undefined && { [SEED_ENV]: String(seed) }) };
}

function runCommand(command, cwd, timeoutMs, seed) {
  return new Promise(resolve => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, env: testEnv(seed) });
    let output = '', timedOut = false;
    const keep = chunk => { output = (output + chunk).slice(-8 * 1024 * 1024); };
    child.stdout.on('data', keep); child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', error => { output += '\n' + error.message; });
    child.on('close', code => { clearTimeout(timer); resolve({ exitCode: code, timedOut, output }); });
  });
}

// Runs a test command at the project root, saves its whole output and reads the passed and failed counts.
async function runTests(command, projectDir, timeoutSec, outputFile, seed) {
  const started = Date.now();
  const run = await runCommand(command, projectDir, timeoutSec * 1000, seed);
  fs.writeFileSync(outputFile, run.output);
  return { command, exitCode: run.exitCode, timedOut: run.timedOut, ms: Date.now() - started, ...countTests(run.output), output: outputFile };
}

// The solver's own tests as the prompt asks for them. Run before hidden/ is copied in: `node --test` with no file
// argument runs every test file under the project, so afterwards it would count the hidden tests too.
function selfTest(task, projectDir, outputFile) {
  return runTests(SELF_TEST, projectDir, task.grade.timeoutSec, outputFile);
}

// Copies the task's hidden/ folder in as <project>/hidden/ (where grade.json's command and the tests' ../ imports expect it),
// runs the command and removes the copy again, so no later solver finds the hidden tests in an earlier run's folder.
// The command alone is given the seed; without one the tests draw their own.
async function grade(task, projectDir, outputFile, seed) {
  const hidden = path.join(projectDir, 'hidden');
  copyTree(task.hidden, hidden);
  try { return await runTests(task.grade.command, projectDir, task.grade.timeoutSec, outputFile, seed); }
  finally { fs.rmSync(hidden, { recursive: true, force: true, maxRetries: 5 }); }
}

module.exports = { grade, selfTest, countTests, runCommand, SELF_TEST };
