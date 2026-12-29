import { createRequire } from 'node:module';
import { clipboardSuites } from './gui-suites.mjs';

const require = createRequire(import.meta.url);

export const workflowFile = '.github/workflows/build-windows.yml';

export function parseWorkflow(source) {
  // Artifact selection also imports this module, before any dependencies are installed.
  const workflow = require('js-yaml').load(source);
  if (!workflow?.jobs?.windows?.steps) throw new Error('The workflow has no Windows steps.');
  for (const job of Object.values(workflow.jobs)) for (const row of [job, ...job.steps ?? []]) readContinuation(row);
  return workflow;
}

// An independent check keeps running after an earlier check failed, so one round reports every failure:
//   if: ${{ !cancelled() && <what it needs> && (<its own condition>) }}
// Readers see the step's own condition in `if` and what it needs in `continues`.
const need = String.raw`(?:steps\.[\w-]+\.outcome|needs\.[\w-]+\.result|needs\.[\w-]+\.outputs\['[\w-]+'\]) [=!]= '[\w-]*'`;
const continuation = new RegExp(String.raw`^\$\{\{ !cancelled\(\)((?: && ${need})*)(?: && \((.*)\))? \}\}$`);
function readContinuation(row) {
  const match = typeof row.if === 'string' && continuation.exec(row.if);
  if (!match) return;
  row.continues = match[1].split(' && ').filter(Boolean);
  if (match[2] === undefined) delete row.if; else row.if = match[2];
}

const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const isNpmTest = run => /^\s*npm test\s*$/m.test(run || '');
const isUnitPart = run => /^\s*node scripts\/unit-shards\.mjs --part \d+\s*$/.test(run);
const clipboardCommands = new Set(clipboardSuites);

function skipReason(step) {
  if (step.name === 'Record beta build-only mode') return 'The full local replica never enables beta build-only mode.';
  if (step.id === 'affected' || step.name === 'Explain selected and skipped GUI suites' || step.name === 'Run selected test files') return 'The affected-test command is the local selector; the full replica keeps its full unit/GUI commands.';
  if (step.uses) {
    if (step.uses.startsWith('actions/checkout@')) return 'Use the current checkout; no checkout or reset.';
    if (step.uses.startsWith('actions/setup-node@')) return 'Use the installed Node.js; no runtime installation.';
    if (step.uses.startsWith('actions/upload-artifact@')) return 'Keep local artifacts and logs; no upload.';
    if (step.uses.startsWith('actions/download-artifact@')) return 'Use the preceding local Windows build; no download.';
    throw new Error(`Unsupported workflow action in ${step.name}: ${step.uses}`);
  }
  if (step.id === 'version' && step.name === 'Validate release version') return 'Skip release/tag validation; supply the package version locally.';
  if (/^\s*npm ci\b/m.test(step.run || '')) return 'Use installed locked dependencies; no npm ci.';
  if (/\bnpm\s+(?:install|i)\s+[^\r\n]*(?:--global|-g)(?=\s|$)/.test(step.run || '')) return 'Use installed CLIs; no global installation.';
  if (typeof step.run !== 'string' || !step.run.trim()) throw new Error(`Missing run command in ${step.name}.`);
  const suites = [...step.run.matchAll(/\bnpm(?:\.cmd)?\s+run\s+test:([\w-]+)(?=\s|$)/g),
    ...step.run.matchAll(/\bnode(?:\.exe)?\s+["']?scripts[\\/]([\w-]+)-smoke\.mjs\b/g)];
  if (suites.some(([, name]) => clipboardCommands.has(name))) {
    return 'Local preflight skips system clipboard tests; run them in remote GitHub Actions.';
  }
  return null;
}

// The entries of a Windows matrix job, each named by its one selector (matrix.part or matrix.shard).
function matrixEntries(workflow, id, selector, label) {
  const job = workflow.jobs[id], matrix = job?.strategy?.matrix, entries = matrix?.include;
  if (!job?.steps) throw new Error(`The workflow has no ${label} steps.`);
  if (!Array.isArray(entries) || !entries.length || Object.keys(matrix).some(key => key !== 'include')
    || entries.some(entry => !/^(?:[a-z-]+|\d+)$/.test(entry[selector])) || new Set(entries.map(entry => entry[selector])).size !== entries.length) {
    throw new Error(`${label}s require an include-only matrix.`);
  }
  return entries.map(entry => ({ id: `${id}/${entry[selector]}`, job, matrix: entry }));
}

// The explicit full replica ignores selective beta gates, never the assertions behind them.
const selectiveGates = new Set(["steps.affected.outputs.full == 'true'", "steps.affected.outputs.full != 'true'",
  'contains(fromJSON(needs.windows.outputs.shards), matrix.shard)']);
const matrixGate = new RegExp(String.raw`^matrix\.(shard|part) == (?:'([a-z-]+)'|(\d+))`
  + String.raw`(?: && (?:contains\(fromJSON\(needs\.windows\.outputs\.gui\), '[a-z-]+'\)|steps\.affected\.outputs\.real == 'true'))?$`);
function inReplica(step, matrix) {
  const gate = step.if?.replace(/^needs\.reuse\.outputs\['build-only'\] != 'true'(?: && )?/, '');
  if (!gate || gate === 'always()' || selectiveGates.has(gate)) return true;
  if (step.name === 'Record beta build-only mode' && gate === "needs.reuse.outputs['build-only'] == 'true'") return true;
  const [, selector, name, number] = matrixGate.exec(gate) ?? [];
  if (!matrix || !Object.hasOwn(matrix, selector)) throw new Error(`Unsupported local step condition in ${step.name}: ${step.if}`);
  return String(matrix[selector]) === (name ?? number);
}

export function localPlan(workflow) {
  const jobs = [{ id: 'windows', job: workflow.jobs.windows }, ...matrixEntries(workflow, 'windows-tests', 'part', 'Windows test part'),
    ...matrixEntries(workflow, 'windows-desktop', 'shard', 'Windows desktop shard')];
  const plan = [];
  for (const { id, job, matrix } of jobs) {
    for (const [index, step] of job.steps.entries()) {
      if (!inReplica(step, matrix)) continue;
      const run = (step.run || '').replace('scripts/affected-tests.mjs --plan .test-output/affected-tests.json --run --kind real', 'scripts/real-cli-tests.cjs')
        .replace('${{ matrix.part }}', matrix?.part);
      plan.push({
        number: plan.length + 1,
        key: `${id}/${slug(step.name || `step-${index + 1}`)}`,
        name: step.name || `Step ${index + 1}`,
        run,
        shell: step.shell || job.defaults?.run?.shell || workflow.defaults?.run?.shell || 'pwsh',
        env: { ...workflow.env, ...job.env, ...step.env },
        skip: skipReason(step),
        // GitHub cancels the whole job at this limit, so no local step may outlast it.
        timeoutMinutes: step['timeout-minutes'] ?? job['timeout-minutes'] ?? null,
        kind: isUnitPart(run) ? 'unit' : /\bnpm run test:|\bnode scripts\/[\w-]+-smoke\.mjs\b/.test(step.run || '') ? 'gui' : 'command',
      });
    }
  }
  return plan;
}

export function selectSteps(steps, { from, only } = {}) {
  if (from && only) throw new Error('--from and --only cannot be combined.');
  const selector = from || only;
  if (!selector) return steps;
  const value = selector.toLowerCase().trim();
  // "npm test" names the whole unit suite, which the workflow spreads over several jobs.
  const exact = step => [String(step.number), step.key, step.name, step.run.trim(), ...step.kind === 'unit' ? ['npm test'] : []].some(item => item.toLowerCase() === value);
  let matches = steps.filter(exact);
  if (!matches.length) matches = steps.filter(step => step.key.includes(value) || step.name.toLowerCase().includes(value));
  const suite = matches.length > 1 && matches.every(step => step.kind === 'unit');
  if (matches.length !== 1 && !suite) throw new Error(`Step selector must match exactly one step: ${selector} (${matches.length} matches).`);
  return only ? matches : steps.slice(steps.indexOf(matches[0]));
}

export function portablePlan(workflow, selected) {
  for (const id of ['linux', 'macos']) {
    const matches = workflow.jobs[id]?.steps?.filter(step => isNpmTest(step.run));
    if (matches?.length !== 1) throw new Error(`Expected one npm test command in ${id}.`);
  }
  const python = workflow.jobs['remote-linux']?.steps?.filter(step => /^\s*python3? -m unittest\b/.test(step.run || ''));
  if (python?.length !== 1) throw new Error('Expected one remote-linux Python unittest command.');
  const env = { ...workflow.env, ...workflow.jobs.windows.env };
  // Only all parts together are npm test.
  const parts = workflow.jobs['windows-tests'].strategy.matrix.include.length;
  const steps = selected.filter(step => !step.skip && step.kind === 'unit').length === parts ? [] : [{
    key: 'portable/npm-test', name: 'Shared Linux/macOS npm test (on this host)', run: 'npm test', shell: 'pwsh', env, kind: 'unit', skip: null,
  }];
  return [...steps, {
    key: 'remote-linux/python-unittest', name: python[0].name, run: python[0].run, shell: 'python',
    env: { ...env, ...workflow.jobs['remote-linux'].env, ...python[0].env }, kind: 'python', skip: null,
  }];
}

export function renderRun(run, version) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('Invalid local package version.');
  const result = run.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expression) => {
    if (expression === 'steps.version.outputs.version') return version;
    throw new Error(`Unsupported GitHub expression: ${expression}`);
  });
  if (result.includes('${{')) throw new Error('Malformed GitHub expression in run command.');
  return result;
}

export function stepEnvironment(base, step, locations, sha) {
  // The 8.3 short TEMP reproduces the Windows runner only; a step from a Linux job keeps this host's own TEMP (Linux has
  // no short names, and its paths compared against long ones would fail here for a reason CI never meets).
  const temp = step.key?.startsWith('remote-linux/') ? {} : { TEMP: locations.temp, TMP: locations.temp, RUNNER_TEMP: locations.temp };
  const values = {
    // Clipboard steps already carry a skip reason. Keep CI for the remaining workflow assertions.
    ...step.env, CI: 'true', AGENTRIX_TEST_TIMEOUT_SCALE: step.env?.AGENTRIX_TEST_TIMEOUT_SCALE ?? '2', ...temp,
    AGENTRIX_DATA_DIR: locations.profile, CODEX_HOME: locations.codex, CLAUDE_CONFIG_DIR: locations.claude,
    GITHUB_SHA: sha, GITHUB_REF: 'refs/heads/ci/local-preflight', GITHUB_REF_NAME: 'ci/local-preflight', GITHUB_REF_TYPE: 'branch',
    GITHUB_WORKSPACE: locations.root, GITHUB_OUTPUT: locations.output, GITHUB_STEP_SUMMARY: locations.summary,
  };
  // These existing opt-ins keep ordinary unit defaults while the profile remains isolated.
  if (step.kind === 'unit') Object.assign(values, { AGENTRIX_TEST_HOME: '1', AGENTRIX_TEST_ZOOM: 'auto', AGENTRIX_TEST_RESTORE: '1' });
  const replaced = new Set([...Object.keys(values), 'AGENTRIX_TEST_HOME', 'AGENTRIX_TEST_ZOOM', 'AGENTRIX_TEST_RESTORE'].map(key => key.toUpperCase()));
  // Run from an Agentrix terminal, the base carries that session's AGENTRIX_* variables (AGENTRIX_BOOTSTRAP names the
  // running app). A runner has none; kept, they let a test's dispatch helper report to the owner's real app.
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => !replaced.has(key.toUpperCase()) && !/^AGENTRIX_/i.test(key)));
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null) env[key] = String(value);
  }
  return env;
}

export function assertPackagingAllowed(step, { linked, directory }) {
  if (!/\bnpm run dist(?::[\w-]+)?\b/.test(step.run)) return;
  if (linked) throw new Error('Packaging refused: node_modules is a symlink/junction. Run from a checkout with a real node_modules directory.');
  if (!directory) throw new Error('Packaging refused: node_modules must be an installed real directory.');
}

export function pythonCommand(run) {
  if (!/^python3?\s+/.test(run) || /[\r\n;|&<>`$]/.test(run)) throw new Error('Unsupported Python workflow command.');
  const words = run.match(/'[^']*'|"[^"]*"|[^\s'"]+/g) || [];
  if (words.join(' ').replace(/\s+/g, ' ') !== run.trim().replace(/\s+/g, ' ')) throw new Error('Unsupported quoting in Python workflow command.');
  return words.slice(1).map(word => /^['"]/.test(word) ? word.slice(1, -1) : word);
}

export function parseOrigin(origin) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(origin.trim());
  if (!match || ['.', '..'].includes(match[2])) throw new Error('Origin must be an ordinary GitHub HTTPS or SSH repository URL without embedded credentials.');
  return { owner: match[1], repo: match[2] };
}

export function preflightBranch(sha, destination) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Preflight requires a full lowercase HEAD SHA.');
  const branch = destination ?? `ci/preflight-${sha.slice(0, 12)}`;
  if (!/^ci\/preflight-[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(branch)) {
    throw new Error('Refusing a push outside a safe ci/preflight-* branch (lowercase letters, numbers and hyphens only).');
  }
  return branch;
}

export function pushArguments(sha, branch, remove = false) {
  const ref = `refs/heads/${preflightBranch(sha, branch)}`;
  // Empty expected value creates only a missing branch; deletion compares the exact original SHA atomically.
  return ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', `--force-with-lease=${ref}:${remove ? sha : ''}`, 'origin', remove ? `:${ref}` : `${sha}:${ref}`];
}

const tagCondition = "startsWith(github.ref, 'refs/tags/v')";
const dryRunCondition = "(github.event_name == 'workflow_dispatch' && inputs.release_dry_run)";
export const buildOnlyCondition = "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/beta' && inputs.build_only";
export const windowsBetaCondition = `(${buildOnlyCondition}) || (!inputs.full_matrix && ((startsWith(github.ref, 'refs/tags/v') && contains(github.ref, '-beta.')) || github.ref == 'refs/heads/beta'))`;
export const releaseMutationCondition = `${tagCondition} && !${dryRunCondition}`;
export const releaseJobCondition = [
  `always() && !cancelled() && (${tagCondition} || ${dryRunCondition}) &&`,
  "needs.reuse.result == 'success' && needs['upgrade-check'].result == 'success' && (needs.reuse.outputs['run-id'] != '' ||",
  "(needs.windows.result == 'success' && needs['windows-tests'].result == 'success' && needs['windows-desktop'].result == 'success' && (needs.reuse.outputs['windows-only'] == 'true' || (needs.macos.result == 'success' && needs.linux.result == 'success' && needs['remote-linux'].result == 'success'))))",
].join(' ');

const condition = value => typeof value === 'string' ? value.replace(/^\$\{\{\s*|\s*\}\}$/g, '').replace(/\s+/g, ' ').trim() : '';

export function expectedRemoteJobs(workflow, { windowsOnly = false } = {}) {
  for (const id of ['reuse', 'windows', 'windows-tests', 'windows-desktop', 'upgrade-check', 'macos', 'linux', 'remote-linux', 'release']) {
    if (!workflow.jobs[id]) throw new Error(`Required workflow job is missing: ${id}`);
  }
  const release = workflow.jobs.release;
  if (condition(release.if) !== releaseJobCondition) throw new Error('Release must remain restricted to version tags or explicit dispatch dry runs, with successful builds or verified reuse.');
  const mutations = release.steps.filter(step => /\bgh\s+release\s+(?:create|upload|edit|delete)\b/.test(step.run || ''));
  if (!mutations.length || mutations.some(step => condition(step.if) !== releaseMutationCondition)) {
    throw new Error('Every release mutation must be restricted to version tags and exclude dispatch dry runs.');
  }
  const expected = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const matrix = job.strategy?.matrix;
    if (matrix && (!Array.isArray(matrix.include) || Object.keys(matrix).some(key => key !== 'include'))) {
      throw new Error(`Unsupported matrix in ${id}; cannot verify every job safely.`);
    }
    const entries = matrix ? matrix.include : [{}];
    if (!entries.length) throw new Error(`Empty matrix in ${id}.`);
    for (const entry of entries) {
      const name = (job.name || id).replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/g, (_, key) => {
        if (!Object.hasOwn(entry, key)) throw new Error(`Unknown matrix name field in ${id}: ${key}`);
        return String(entry[key]);
      });
      if (name.includes('${{')) throw new Error(`Unsupported job name expression in ${id}.`);
      expected.push({ name, conclusion: id === 'release' || (windowsOnly && ['macos', 'linux', 'remote-linux'].includes(id)) ? 'skipped' : 'success' });
    }
  }
  if (new Set(expected.map(job => job.name)).size !== expected.length) throw new Error('Workflow job names must be unique for remote verification.');
  return expected;
}

export const installerArtifacts = ['Agentrix-windows-x64', 'Agentrix-macos-arm64', 'Agentrix-linux-x64', 'Agentrix-linux-arm64'];

async function listWorkflowResults(read, endpoint, key) {
  const result = [];
  for (let page = 1; ; page++) {
    const response = await read(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    if (!Array.isArray(response[key]) || !Number.isSafeInteger(response.total_count) || response.total_count < 0) {
      throw new Error(`Incomplete ${key} response.`);
    }
    result.push(...response[key]);
    if (result.length >= response.total_count) return result;
    if (!response[key].length) throw new Error(`Incomplete ${key} pagination.`);
  }
}

export async function findInstallerArtifactIds(read, { repository, sha, runId, artifactNames = installerArtifacts, now = Date.now }) {
  if (!Array.isArray(artifactNames) || !artifactNames.length || new Set(artifactNames).size !== artifactNames.length
    || artifactNames.some(name => !installerArtifacts.includes(name))) throw new Error('Invalid installer artifact selection.');
  const artifacts = await listWorkflowResults(read, `/repos/${repository}/actions/runs/${runId}/artifacts`, 'artifacts');
  // Leave enough time for a release to download and verify the selected immutable artifacts.
  const expiresAfter = now() + 60 * 60_000;
  const ids = [];
  for (const name of artifactNames) {
    const matches = artifacts.filter(artifact => artifact.name === name);
    if (matches.length !== 1) return null;
    const artifact = matches[0];
    if (!Number.isSafeInteger(artifact.id) || artifact.id <= 0 || artifact.expired !== false
      || !(Date.parse(artifact.expires_at) >= expiresAfter) || !(artifact.size_in_bytes > 0)
      || artifact.workflow_run?.id !== runId || artifact.workflow_run?.head_sha !== sha) return null;
    ids.push(artifact.id);
  }
  return new Set(ids).size === artifactNames.length ? ids : null;
}

// Only real build/test runs qualify. A green run that merely reused another run's artifacts is not evidence itself.
export async function findReusableRun(read, { repository, sha, runId, requiredJobs, artifactNames = installerArtifacts, allowBuildOnly = false, now = Date.now }) {
  if (!Array.isArray(requiredJobs) || !requiredJobs.length || new Set(requiredJobs).size !== requiredJobs.length) {
    throw new Error('Reuse requires a nonempty, unique list of build/test jobs.');
  }
  const root = `/repos/${repository}`;
  const current = await read(`${root}/actions/runs/${runId}`);
  const sameWorkflow = run => run.repository?.full_name === repository && run.head_repository?.full_name === repository
    && run.head_sha === sha && run.workflow_id === current.workflow_id && run.path?.split('@', 1)[0] === workflowFile;
  if (!Number.isSafeInteger(current.workflow_id) || !sameWorkflow(current) || current.id !== runId) throw new Error('Current workflow identity does not match.');
  const eligible = run => Number.isSafeInteger(run.id) && run.id > 0 && run.id !== runId
    && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0
    && sameWorkflow(run) && run.status === 'completed' && run.conclusion === 'success'
    && ['workflow_dispatch', 'push'].includes(run.event);

  const runs = await listWorkflowResults(read, `${root}/actions/workflows/${workflowFile.split('/').at(-1)}/runs?head_sha=${sha}&status=success`, 'workflow_runs');
  for (const run of runs) {
    if (!eligible(run)) continue;
    const jobs = await listWorkflowResults(read, `${root}/actions/runs/${run.id}/jobs?filter=latest`, 'jobs');
    const buildOnly = jobs.some(job => job.name === 'Windows x64 build'
      && job.steps?.some(step => step.name === 'Record beta build-only mode' && step.conclusion === 'success'));
    // Only beta tags admit this explicitly recorded dispatch; missing desktop jobs
    // on an ordinary run must never silently lower the required test coverage.
    if (buildOnly && (!allowBuildOnly || run.event !== 'workflow_dispatch' || run.head_branch !== 'beta'
      || artifactNames.length !== 1 || artifactNames[0] !== installerArtifacts[0])) continue;
    const required = buildOnly ? ['Select tested build', 'Windows x64 build'] : requiredJobs;
    if (!required.every(name => {
      const matches = jobs.filter(job => job.name === name);
      return matches.length === 1 && matches[0].status === 'completed' && matches[0].conclusion === 'success';
    })) continue;
    const artifactIds = await findInstallerArtifactIds(read, { repository, sha, runId: run.id, artifactNames, now });
    if (!artifactIds) continue;
    // A rerun can have started while the jobs/artifacts were being inspected.
    const checked = await read(`${root}/actions/runs/${run.id}`);
    if (eligible(checked) && checked.id === run.id && checked.run_attempt === run.run_attempt) return { runId: run.id, artifactIds };
  }
  return null;
}

export function verifyDispatchedRun(run, { runId, sha, branch }) {
  const canonicalPath = typeof run.path === 'string' ? run.path.split('@', 1)[0] : null;
  if (run.id !== runId || run.head_sha !== sha || run.head_branch !== branch || run.event !== 'workflow_dispatch' || canonicalPath !== workflowFile) {
    throw new Error('Dispatched workflow identity does not match the returned run ID, HEAD, branch and workflow.');
  }
}

export async function pollWorkflowRun(readRun, { deadline, inspect, now = Date.now, wait = delay => new Promise(resolve => setTimeout(resolve, delay)) }) {
  const remaining = () => {
    const duration = deadline - now();
    if (duration <= 0) throw new Error('Workflow did not finish within 110 minutes.');
    return duration;
  };
  for (;;) {
    let run;
    try { run = await readRun(Math.min(60_000, remaining())); }
    catch (error) { remaining(); throw error; }
    remaining();
    inspect(run);
    if (run.status === 'completed') return run;
    await wait(Math.min(30_000, remaining()));
  }
}

export function assessRemoteJobs(jobs, expected, conclusion) {
  const problems = [];
  for (const entry of expected) {
    const matches = jobs.filter(job => job.name === entry.name);
    if (matches.length !== 1) problems.push(`${entry.name}: expected one job, found ${matches.length}`);
    else if (matches[0].status !== 'completed' || matches[0].conclusion !== entry.conclusion) {
      problems.push(`${entry.name}: ${matches[0].conclusion || matches[0].status}, expected ${entry.conclusion}`);
    }
  }
  for (const job of jobs) {
    if (!expected.some(entry => entry.name === job.name) && (job.status !== 'completed' || job.conclusion !== 'success')) {
      problems.push(`${job.name}: unexpected job did not succeed`);
    }
  }
  if (conclusion !== 'success') problems.push(`Workflow conclusion: ${conclusion || 'unknown'}`);
  return { success: problems.length === 0, problems };
}

export function tailLines(value, count = 40) {
  return value.trimEnd().split(/\r?\n/).slice(-count).join('\n');
}

export async function collectLogExcerpt(chunks) {
  const decoder = new TextDecoder();
  const before = [], tail = [], groups = [];
  let pending = '', following = 0;
  const addLine = line => {
    const match = /Error:|Timed out|not ok/i.exec(line);
    const displayed = line.length <= 4000 ? line : `...${line.slice(Math.max(0, (match?.index ?? line.length) - 1000), Math.max(0, (match?.index ?? line.length) - 1000) + 4000)}`;
    if (following > 0) { groups.at(-1).push(displayed); following--; }
    else if (match) {
      groups.push([...before, displayed]);
      if (groups.length > 8) groups.shift();
      following = 3;
    }
    before.push(displayed); if (before.length > 3) before.shift();
    tail.push(displayed); if (tail.length > 40) tail.shift();
  };
  for await (const chunk of chunks) {
    pending += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    const lines = pending.split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) addLine(line);
    // A malformed log without newlines must not grow memory without bound.
    if (pending.length > 65536) { addLine(pending); pending = pending.slice(-64); }
  }
  pending += decoder.decode();
  if (pending) addLine(pending);
  return `${groups.length ? `Error context (up to 8 matches):\n${groups.map(group => group.join('\n')).join('\n...\n')}\n\n` : ''}Log tail:\n${tail.join('\n')}`;
}

export function parseArguments(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) return { help: true };
  const [mode, ...args] = argv;
  if (!['local', 'remote'].includes(mode)) throw new Error('Choose local or remote mode.');
  const options = { mode };
  while (args.length) {
    const flag = args.shift();
    if (!['--from', '--only', '--ref'].includes(flag) || !args[0] || args[0].startsWith('--')) throw new Error(`Invalid option: ${flag}`);
    const key = flag.slice(2);
    if (options[key]) throw new Error(`Repeated option: ${flag}`);
    options[key] = args.shift();
  }
  if (options.from && options.only) throw new Error('--from and --only cannot be combined.');
  if (mode === 'remote' && (options.from || options.only)) throw new Error('Remote mode always runs the complete workflow.');
  if (mode === 'local' && options.ref) throw new Error('--ref is a remote destination branch option.');
  return options;
}
