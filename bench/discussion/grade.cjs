// Grades the claims of one answer against the key: by running each claim's example on the case's product and on the right one,
// and where that shows nothing, by the place and the rule it names.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const RUNNER = path.join(__dirname, 'example-runner.mjs');
const EXAMPLE_LIMIT_MS = 20_000, MAX_STEPS = 60;
// How far from the changed lines a claim may point and still mean them.
const NEAR_LINES = 3;

// The steps of a claim's example, or null when it is not a list of calls.
function stepsOf(example) {
  let steps;
  try { steps = JSON.parse(example); } catch { return null; }
  const isStep = step => typeof step?.call === 'string' && (step.args === undefined || Array.isArray(step.args));
  return Array.isArray(steps) && steps.length > 0 && steps.length <= MAX_STEPS && steps.every(isStep) ? steps : null;
}

// What each step gave on one product; 'timeout' when it never ended, null when the example could not be run at all.
function runExample(product, steps, limitMs = EXAMPLE_LIMIT_MS) {
  const dir = fs.mkdtempSync(path.join(path.dirname(product), 'data-'));
  return new Promise(resolve => {
    const child = spawn(process.execPath, [RUNNER, product, dir], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: limitMs, killSignal: 'SIGKILL' });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', () => resolve(null));
    child.on('close', (code, signal) => {
      if (signal) return resolve('timeout');
      try { resolve(code === 0 ? JSON.parse(output) : null); } catch { resolve(null); }
    });
    child.stdin.end(JSON.stringify(steps));
  });
}

const slashes = file => file.trim().replaceAll('\\', '/').replace(/^\.\//, '');
const distance = (claim, { file, from, to }) => slashes(claim.file) === file ? Math.max(from - claim.line, claim.line - to, 0) : Infinity;
const byPlace = (claim, faults) => faults.toSorted((a, b) => distance(claim, a) - distance(claim, b) || 0);

// Which fault a claim names and how that was seen: `example`, `place`, or null for a wrong claim. An example can show several
// faults; the claim is one claim, so it counts for the one nearest to the place it names.
async function gradeClaim(claim, { right, broken, faults }) {
  const steps = stepsOf(claim.example), expected = steps && await runExample(right, steps);
  if (Array.isArray(expected) && !isDeepStrictEqual(await runExample(broken, steps), expected)) {
    const single = await Promise.all(faults.map(async fault => !isDeepStrictEqual(await runExample(fault.dir, steps), expected)));
    const shown = faults.filter((_, index) => single[index]);
    return { by: 'example', fault: byPlace(claim, shown.length ? shown : faults)[0].name };
  }
  const rules = claim.rule.match(/\d+\.\d+/g) ?? [];
  const near = byPlace(claim, faults).find(fault => distance(claim, fault) <= NEAR_LINES && fault.rules.some(rule => rules.includes(rule)));
  return near ? { by: 'place', fault: near.name } : { by: null, fault: null };
}

// The graded claims, the faults they found (each once, `example` before `place`) and how many claims were wrong.
async function gradeClaims(claims, answer) {
  const graded = [];
  for (const claim of claims) graded.push({ ...claim, ...await gradeClaim(claim, answer) });
  const found = answer.faults.flatMap(({ name }) => {
    const by = ['example', 'place'].find(way => graded.some(claim => claim.fault === name && claim.by === way));
    return by ? [{ fault: name, by }] : [];
  });
  return { claims: graded, found, wrong: graded.filter(claim => !claim.by).length };
}

module.exports = { gradeClaims, runExample };
