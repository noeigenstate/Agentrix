const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const helpers = import('../scripts/ci-preflight-core.mjs');
const source = fs.readFileSync(path.join(__dirname, '../.github/workflows/build-windows.yml'), 'utf8');
const sha = 'a'.repeat(40);
const branch = `ci/preflight-${sha.slice(0, 12)}`;
const workflow = async () => (await helpers).parseWorkflow(source);

test('local selection skips clipboard steps with a reason and retains subsequent work', async () => {
  const { localPlan, selectSteps } = await helpers;
  const steps = localPlan(await workflow());
  for (const name of ['workspace', 'editor-terminals', 'clipboard', 'gpu-terminal']) {
    const step = steps.find(step => step.run.includes('npm run test:' + name + ' '));
    assert.ok(step, name); assert.match(step.skip || '', /system clipboard.*GitHub Actions/, name);
    assert.equal(selectSteps(steps, { only: step.key })[0].skip, step.skip);
    const following = selectSteps(steps, { from: step.key });
    assert.ok(following.slice(1).some(row => !row.skip), name + ': later steps remain selected');
  }
  assert.equal(steps.find(step => step.name === 'Create checksum and build notes').skip, null);
  assert.ok(steps.filter(step => step.kind === 'unit').every(step => step.skip === null));
});

test('local selection recognizes direct guarded scripts without masking unrelated commands', async () => {
  const { localPlan } = await helpers;
  const parsed = await workflow();
  const commands = ['node scripts/workspace-smoke.mjs', 'node scripts/retry.mjs node scripts/gpu-terminal-smoke.mjs --packaged',
    'npm.cmd run test:clipboard -- --packaged', 'node --test tests/clipboard-writes.test.cjs', 'npm run test:dashboard -- --packaged'];
  parsed.jobs.windows.steps = commands.map((run, index) => ({ name: 'Command ' + index, run }));
  const steps = localPlan(parsed).slice(0, commands.length);
  for (const row of steps.slice(0, 3)) assert.match(row.skip || '', /system clipboard/);
  for (const row of steps.slice(3)) assert.equal(row.skip, null);
});

test('full local preflight keeps tests despite build-only gates and never executes its marker', async () => {
  const { localPlan } = await helpers;
  const steps = localPlan(await workflow());
  assert.match(steps.find(step => step.name === 'Record beta build-only mode').skip, /never enables beta build-only/);
  for (const name of ['Real Claude CLI contract (offline)', 'Run unit and integration tests']) {
    assert.equal(steps.find(step => step.name === name).skip, null);
  }
  assert.equal(steps.find(step => step.name === 'Run selected test files').skip.includes('full replica'), true);
});

test('local plan replays the Windows build, then every test part and every desktop shard in matrix order', async () => {
  const { localPlan } = await helpers;
  const parsed = await workflow();
  const steps = localPlan(parsed);
  const desktop = parsed.jobs['windows-desktop'];
  const tests = parsed.jobs['windows-tests'], parts = tests.strategy.matrix.include;
  const ordered = [...parsed.jobs.windows.steps, ...parts.flatMap(({ part }) => tests.steps.filter(step => part === 1 || !step.if?.startsWith('matrix.part == 1'))), ...desktop.strategy.matrix.include.flatMap(({ shard }) =>
    desktop.steps.filter(step => !step.if || step.if === 'always()' || step.if === 'contains(fromJSON(needs.windows.outputs.shards), matrix.shard)' || step.if.startsWith(`matrix.shard == '${shard}'`)))];
  assert.deepEqual(steps.map(step => step.name), ordered.map(step => step.name));
  assert.equal(steps.length, 87);
  assert.equal(steps.filter(step => step.run?.includes('lead-switch-smoke.mjs')).length, 1);
  const roleChecks = steps.filter(step => step.name === 'Verify role replies and read-only dispatch');
  assert.equal(roleChecks.length, 1);
  assert.match(roleChecks[0].key, /^windows-desktop\/reading\//);
  assert.match(roleChecks[0].run, /room-role-tools\.test\.cjs.*codex-permissions\.test\.cjs/);
  assert.deepEqual(steps.map(step => step.number), Array.from({ length: steps.length }, (_, index) => index + 1));
  assert.equal(new Set(steps.map(step => step.key)).size, steps.length);
  const skipped = steps.filter(step => step.skip);
  assert.match(skipped.find(step => step.name === 'Check out source').skip, /current checkout/);
  assert.match(skipped.find(step => step.name === 'Set up Node.js').skip, /installed Node/);
  assert.match(skipped.find(step => step.name === 'Validate release version').skip, /release\/tag/);
  assert.match(skipped.find(step => step.name === 'Install locked dependencies').skip, /no npm ci/);
  assert.match(skipped.find(step => step.name === 'Install Codex CLI for offline startup checks').skip, /no global installation/);
  assert.ok(skipped.filter(step => step.name.startsWith('Upload')).every(step => /no upload/.test(step.skip)));
  assert.ok(skipped.filter(step => step.name.startsWith('Download')).every(step => /no download/.test(step.skip)));
  assert.equal(skipped.filter(step => step.name.startsWith('Download')).length, 4);
  for (const step of steps) {
    assert.equal(step.env.CI, 'true');
    assert.equal(step.env.CSC_IDENTITY_AUTO_DISCOVERY, 'false');
    assert.equal(step.env.AGENTRIX_TEST_TIMEOUT_SCALE, '3');
    const job = parsed.jobs[step.key.split('/')[0]];
    assert.equal(step.timeoutMinutes, job['timeout-minutes']);
  }
  const units = steps.filter(step => step.kind === 'unit');
  assert.deepEqual(units.map(step => [step.key, step.run]), [1, 2, 3].map(part =>
    [`windows-tests/${part}/run-unit-and-integration-tests`, `node scripts/unit-shards.mjs --part ${part}`]));
  assert.equal(steps.filter(step => step.name === 'Real Claude CLI contract (offline)').length, 1);
  const realCli = steps.find(step => step.name === 'Real Claude CLI contract (offline)');
  assert.ok(realCli.number < units[0].number);
  assert.equal(realCli.env.AGENTRIX_REQUIRE_REAL_CLI, '1');
  assert.match(realCli.run, /package-lock\.json/); assert.match(realCli.run, /claude\.exe/);
  assert.match(realCli.run, /node scripts\/real-cli-tests\.cjs --locked-prefix "\$RUNNER_TEMP\/claude-contract"/);
  assert.equal(steps.filter(step => step.kind === 'gui').length, 18);
  assert.equal(steps.find(step => step.name === 'Build Windows installer').kind, 'command');
  assert.equal(steps.find(step => step.name === 'Create checksum and build notes').skip, null);
  const setup = steps.filter(step => step.run === 'node scripts/build-ssh-askpass.cjs');
  assert.equal(setup.length, 3);
  for (const { shard } of desktop.strategy.matrix.include) {
    const shardSteps = steps.filter(step => step.key.startsWith(`windows-desktop/${shard}/`));
    const helpers = shardSteps.find(step => step.run === 'node scripts/build-ssh-askpass.cjs');
    assert.equal(helpers.skip, null);
    assert.equal(helpers.kind, 'command');
    assert.ok(shardSteps.indexOf(helpers) < shardSteps.findIndex(step => step.kind === 'gui'));
  }
});

test('workflow planning refuses unsupported actions and absent commands instead of silently skipping them', async () => {
  const { parseWorkflow, localPlan } = await helpers;
  assert.throws(() => parseWorkflow('jobs: {}'), /no Windows steps/);
  const parsed = await workflow();
  parsed.jobs.windows.steps = [{ name: 'New action', uses: 'vendor/task@v1' }];
  assert.throws(() => localPlan(parsed), /Unsupported workflow action/);
  parsed.jobs.windows.steps = [{ name: 'Empty' }];
  assert.throws(() => localPlan(parsed), /Missing run command/);
});

test('local planning rejects unknown conditions and non-include or duplicated desktop shards', async () => {
  const { localPlan } = await helpers;
  const parsed = await workflow();
  const desktop = parsed.jobs['windows-desktop'];
  desktop.steps.push({ name: 'Unknown condition', if: 'inputs.skip_tests', run: 'echo unsafe' });
  assert.throws(() => localPlan(parsed), /Unsupported local step condition/);
  desktop.steps.pop();
  desktop.strategy.matrix.include.push(desktop.strategy.matrix.include[0]);
  assert.throws(() => localPlan(parsed), /include-only matrix/);
  desktop.strategy.matrix = { shard: ['one', 'two'] };
  assert.throws(() => localPlan(parsed), /include-only matrix/);
  delete parsed.jobs['windows-desktop'];
  assert.throws(() => localPlan(parsed), /no Windows desktop shard steps/);
  delete parsed.jobs['windows-tests'];
  assert.throws(() => localPlan(parsed), /no Windows test part steps/);
});

test('--only and --from select real workflow numbers, names, commands and unique fragments without adding steps', async () => {
  const { localPlan, selectSteps } = await helpers;
  const steps = localPlan(await workflow());
  const units = steps.filter(step => step.kind === 'unit'), [unit] = units;
  for (const selector of [String(unit.number), unit.key, unit.run]) assert.deepEqual(selectSteps(steps, { only: selector }), [unit]);
  for (const selector of ['npm test', unit.name, 'unit and integration']) assert.deepEqual(selectSteps(steps, { only: selector }), units, 'the whole suite');
  const selected = selectSteps(steps, { from: 'Build Windows installer' });
  assert.deepEqual(selected, steps.slice(steps.indexOf(steps.find(step => step.run === 'npm run dist'))));
  assert.deepEqual(selectSteps(steps), steps);
  assert.throws(() => selectSteps(steps, { only: 'Verify' }), /exactly one step/);
  assert.throws(() => selectSteps(steps, { from: 'unknown' }), /0 matches/);
  assert.throws(() => selectSteps(steps, { from: '1', only: '2' }), /cannot be combined/);
});

test('portable passes derive Python from remote-linux and deduplicate npm test against selected Windows coverage', async () => {
  const { localPlan, selectSteps, portablePlan, pythonCommand } = await helpers;
  const parsed = await workflow();
  const steps = localPlan(parsed);
  const extras = portablePlan(parsed, steps);
  assert.equal(extras.length, 1);
  assert.equal(extras[0].kind, 'python');
  assert.equal(extras[0].run, parsed.jobs['remote-linux'].steps.find(step => step.run?.startsWith('python3')).run);
  assert.deepEqual(pythonCommand(extras[0].run), ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'remote_worker_test.py', '-v']);
  assert.deepEqual(portablePlan(parsed, selectSteps(steps, { from: 'npm test' })), extras);
  // Resuming after the first part covers only some of npm test, so it runs once in full.
  const resumed = portablePlan(parsed, selectSteps(steps, { from: 'windows-tests/2/run-unit-and-integration-tests' }));
  assert.deepEqual(resumed.map(step => step.kind), ['unit', 'python']);
  assert.equal(resumed.filter(step => step.run === 'npm test').length, 1);
  delete parsed.jobs.macos;
  assert.throws(() => portablePlan(parsed, steps), /one npm test command in macos/);
  for (const command of ['python3 -m unittest; echo bad', 'python3 -m unittest\nwhoami', 'python3 -p "unclosed', 'node scripts/test.mjs']) {
    assert.throws(() => pythonCommand(command), /Unsupported/);
  }
});

test('checksum command substitutes only the validated package version and rejects unknown or malformed expressions', async () => {
  const { localPlan, renderRun } = await helpers;
  const step = localPlan(await workflow()).find(step => step.name === 'Create checksum and build notes');
  const rendered = renderRun(step.run, '1.3.22-beta.1');
  assert.match(rendered, /\$version = '1\.3\.22-beta\.1'/);
  assert.match(rendered, /GITHUB_SHA/);
  assert.match(rendered, /GITHUB_STEP_SUMMARY/);
  assert.doesNotMatch(rendered, /\$\{\{/);
  assert.throws(() => renderRun('echo ${{ secrets.TOKEN }}', '1.3.22'), /Unsupported GitHub expression/);
  assert.throws(() => renderRun('echo ${{ broken', '1.3.22'), /Malformed GitHub expression/);
  assert.throws(() => renderRun(step.run, "1.2.3'; whoami"), /Invalid local package version/);
});

test('per-step environments preserve system variables and isolate profiles, CLI homes, short TEMP and GitHub context', async () => {
  const { localPlan, stepEnvironment } = await helpers;
  const steps = localPlan(await workflow());
  const base = Object.freeze({ SystemDrive: 'C:', Path: 'tools', temp: 'old temp', Tmp: 'old tmp', ci: 'false', CODEX_HOME: 'real-login', AGENTRIX_DATA_DIR: 'real-profile', AGENTRIX_TEST_HOME: '1', AGENTRIX_TEST_ZOOM: 'auto',
    AGENTRIX_BOOTSTRAP: 'real-app', agentrix_seats: 'real-seats' });
  const locations = {
    root: 'C:\\source', temp: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\PF123456',
    profile: 'C:\\scratch\\s0001\\profile', codex: 'C:\\scratch\\s0001\\codex', claude: 'C:\\scratch\\s0001\\claude',
    output: 'C:\\logs\\step.github-output', summary: 'C:\\logs\\summary.md',
  };
  const gui = stepEnvironment(base, steps.find(step => step.kind === 'gui'), locations, sha);
  assert.equal(gui.SystemDrive, 'C:');
  assert.equal(gui.Path, 'tools');
  assert.equal(gui.CI, 'true');
  assert.equal(gui.AGENTRIX_TEST_TIMEOUT_SCALE, '3');
  assert.equal(gui.CSC_IDENTITY_AUTO_DISCOVERY, 'false');
  assert.equal(gui.TEMP, locations.temp);
  assert.equal(gui.TMP, locations.temp);
  assert.equal(gui.RUNNER_TEMP, locations.temp);
  assert.equal(gui.AGENTRIX_DATA_DIR, locations.profile);
  assert.equal(gui.CODEX_HOME, locations.codex);
  assert.equal(gui.CLAUDE_CONFIG_DIR, locations.claude);
  assert.equal(gui.GITHUB_SHA, sha);
  assert.equal(gui.GITHUB_REF_TYPE, 'branch');
  assert.equal(gui.GITHUB_WORKSPACE, locations.root);
  assert.equal(gui.GITHUB_OUTPUT, locations.output);
  assert.equal(gui.GITHUB_STEP_SUMMARY, locations.summary);
  for (const key of ['temp', 'Tmp', 'ci', 'AGENTRIX_TEST_HOME', 'AGENTRIX_TEST_ZOOM', 'AGENTRIX_BOOTSTRAP', 'agentrix_seats']) assert.equal(Object.hasOwn(gui, key), false, key);
  const unit = stepEnvironment(base, steps.find(step => step.kind === 'unit'), { ...locations, profile: 'C:\\scratch\\s0002\\profile', codex: 'C:\\scratch\\s0002\\codex' }, sha);
  assert.equal(unit.AGENTRIX_TEST_HOME, '1');
  assert.equal(unit.AGENTRIX_TEST_ZOOM, 'auto');
  assert.notEqual(unit.AGENTRIX_DATA_DIR, gui.AGENTRIX_DATA_DIR);
  assert.notEqual(unit.CODEX_HOME, gui.CODEX_HOME);
  assert.equal(base.CODEX_HOME, 'real-login');
  assert.equal(stepEnvironment(base, { kind: 'unit', env: {} }, locations, sha).AGENTRIX_TEST_TIMEOUT_SCALE, '2');
  // A Linux job's step keeps this host's TEMP: the short alias reproduces the Windows runner only.
  const linux = stepEnvironment(base, { key: 'remote-linux/python-unittest', kind: 'python', env: {} }, locations, sha);
  assert.equal(linux.temp, 'old temp');
  for (const key of ['TEMP', 'TMP', 'RUNNER_TEMP']) assert.equal(Object.hasOwn(linux, key), false, key);
});

test('packaging refuses symlink/junction and absent node_modules while unit-only selection remains runnable', async () => {
  const { localPlan, assertPackagingAllowed } = await helpers;
  const steps = localPlan(await workflow());
  const dist = steps.find(step => step.run === 'npm run dist');
  assert.throws(() => assertPackagingAllowed(dist, { linked: true, directory: true }), /symlink\/junction/);
  assert.throws(() => assertPackagingAllowed(dist, { linked: false, directory: false }), /installed real directory/);
  assert.doesNotThrow(() => assertPackagingAllowed(dist, { linked: false, directory: true }));
  assert.doesNotThrow(() => assertPackagingAllowed(steps.find(step => step.kind === 'unit'), { linked: true, directory: true }));
});

test('origin parsing accepts ordinary GitHub transports and refuses credential URLs, other hosts, paths and options', async () => {
  const { parseOrigin } = await helpers;
  for (const origin of ['https://github.com/noeigenstate/Agentrix.git', 'git@github.com:noeigenstate/Agentrix.git', 'ssh://git@github.com/noeigenstate/Agentrix.git', 'https://github.com/noeigenstate/Agentrix']) {
    assert.deepEqual(parseOrigin(origin), { owner: 'noeigenstate', repo: 'Agentrix' });
  }
  for (const origin of ['https://token@github.com/owner/repo.git', 'https://github.com.evil.test/owner/repo', 'https://example.com/owner/repo', 'C:\\repo', '--all', 'https://github.com/owner/../repo', 'https://github.com/owner/repo?secret=x', 'https://github.com/owner/..']) {
    assert.throws(() => parseOrigin(origin), /Origin must/);
  }
});

test('push uses a short-SHA default or safe destination and absent/exact-full-SHA leases without tags or submodules', async () => {
  const { preflightBranch, pushArguments } = await helpers;
  assert.equal(preflightBranch(sha), branch);
  const create = pushArguments(sha, branch);
  assert.deepEqual(create.slice(-2), ['origin', `${sha}:refs/heads/${branch}`]);
  assert.ok(create.includes(`--force-with-lease=refs/heads/${branch}:`));
  assert.ok(create.includes('--no-follow-tags'));
  assert.ok(create.includes('--recurse-submodules=no'));
  const remove = pushArguments(sha, branch, true);
  assert.ok(remove.includes(`--force-with-lease=refs/heads/${branch}:${sha}`));
  assert.equal(remove.at(-1), `:refs/heads/${branch}`);
  assert.equal(preflightBranch(sha, 'ci/preflight-review-123'), 'ci/preflight-review-123');
  assert.equal(pushArguments(sha, 'ci/preflight-review-123').at(-1), `${sha}:refs/heads/ci/preflight-review-123`);
  assert.ok(pushArguments(sha, 'ci/preflight-review-123', true).includes(`--force-with-lease=refs/heads/ci/preflight-review-123:${sha}`));
  for (const unsafe of ['main', 'refs/heads/main', 'v1.3.22', 'ci/preflight-', 'ci/preflight-../main', 'ci/preflight-name.lock', 'ci/preflight-ends-', 'ci/preflight--starts', 'ci/preflight-name;whoami', `ci/preflight-${'b'.repeat(65)}`]) {
    assert.throws(() => pushArguments(sha, unsafe), /Refusing a push/);
    assert.throws(() => pushArguments(sha, unsafe, true), /Refusing a push/);
  }
  for (const invalid of ['HEAD', 'a'.repeat(12), 'a'.repeat(39) + ';', sha.toUpperCase()]) assert.throws(() => preflightBranch(invalid), /full lowercase HEAD SHA/);
});

test('remote expectations expand both Linux architectures, all three Windows test parts and all three desktop shards', async () => {
  const { expectedRemoteJobs } = await helpers;
  const parsed = await workflow();
  const expected = expectedRemoteJobs(parsed);
  assert.deepEqual(expected, [
    { name: 'Select tested build', conclusion: 'success' },
    { name: 'Linux SSH integration', conclusion: 'success' },
    { name: 'Windows x64 build', conclusion: 'success' },
    { name: 'Windows tests 1 of 3', conclusion: 'success' },
    { name: 'Windows tests 2 of 3', conclusion: 'success' },
    { name: 'Windows tests 3 of 3', conclusion: 'success' },
    { name: 'Windows desktop interaction', conclusion: 'success' },
    { name: 'Windows desktop terminals', conclusion: 'success' },
    { name: 'Windows desktop reading', conclusion: 'success' },
    { name: 'Windows upgrade from v1.7.4', conclusion: 'success' },
    { name: 'Windows upgrade from v1.7.5-beta.2', conclusion: 'success' },
    { name: 'Windows upgrade from v1.7.5-beta.5', conclusion: 'success' },
    { name: 'macOS Apple silicon build and desktop test', conclusion: 'success' },
    { name: 'Linux x64 build and desktop tests', conclusion: 'success' },
    { name: 'Linux arm64 build and desktop tests', conclusion: 'success' },
    { name: 'Publish GitHub Release', conclusion: 'skipped' },
  ]);
  const releaseIf = parsed.jobs.release.if;
  parsed.jobs.release.if = 'always()';
  assert.throws(() => expectedRemoteJobs(parsed), /restricted to version tags/);
  parsed.jobs.release.if = releaseIf;
  parsed.jobs.linux.strategy.matrix = { arch: ['x64', 'arm64'] };
  assert.throws(() => expectedRemoteJobs(parsed), /Unsupported matrix/);
});

test('exact dispatch verification rejects stale runs, other commits, refs, events and workflows', async () => {
  const { workflowFile, verifyDispatchedRun } = await helpers;
  const expected = { runId: 1234, sha, branch };
  const run = { id: 1234, head_sha: sha, head_branch: branch, event: 'workflow_dispatch', path: workflowFile };
  assert.doesNotThrow(() => verifyDispatchedRun(run, expected));
  for (const suffix of [branch, `refs/heads/${branch}`, sha, 'main']) assert.doesNotThrow(() => verifyDispatchedRun({ ...run, path: `${workflowFile}@${suffix}` }, expected));
  for (const change of [{ id: 1233 }, { head_sha: 'b'.repeat(40) }, { head_branch: 'main' }, { event: 'push' }, { path: '.github/workflows/other.yml' }, { path: '.github/workflows/other.yml@main' }]) {
    assert.throws(() => verifyDispatchedRun({ ...run, ...change }, expected), /identity does not match/);
  }
});

test('Windows-only expectations explicitly skip foreign jobs while remote preflight requests the full matrix', async () => {
  const { expectedRemoteJobs, assessRemoteJobs } = await helpers;
  const parsed = await workflow();
  const full = expectedRemoteJobs(parsed);
  const windows = expectedRemoteJobs(parsed, { windowsOnly: true });
  assert.equal(full.filter(job => job.conclusion === 'success').length, 15);
  assert.deepEqual(windows.filter(job => job.conclusion === 'success').map(job => job.name), [
    'Select tested build', 'Windows x64 build', 'Windows tests 1 of 3', 'Windows tests 2 of 3', 'Windows tests 3 of 3', 'Windows desktop interaction', 'Windows desktop terminals', 'Windows desktop reading',
    'Windows upgrade from v1.7.4', 'Windows upgrade from v1.7.5-beta.2', 'Windows upgrade from v1.7.5-beta.5',
  ]);
  const jobs = windows.map(job => ({ ...job, status: 'completed' }));
  assert.equal(assessRemoteJobs(jobs, windows, 'success').success, true);
  assert.equal(assessRemoteJobs(jobs, full, 'success').success, false);
  const { remoteWorkflowPlan } = await import('../scripts/ci-preflight.mjs');
  const plan = remoteWorkflowPlan(parsed);
  assert.deepEqual(plan.expected, full);
  assert.deepEqual(plan.dispatchRequest(branch), { method: 'POST', body: { ref: branch, inputs: { full_matrix: true }, return_run_details: true } });
});

test('polling bounds each request by the remaining deadline and retains 30-second intervals', async () => {
  const { pollWorkflowRun } = await helpers;
  let clock = 0;
  const timeouts = [], waits = [], inspected = [];
  const statuses = ['queued', 'in_progress', 'completed'];
  const costs = [1000, 30000, 1];
  const run = await pollWorkflowRun(async timeout => {
    timeouts.push(timeout);
    clock += costs.shift();
    return { status: statuses.shift() };
  }, {
    deadline: 95000, now: () => clock,
    wait: async duration => { waits.push(duration); clock += duration; },
    inspect: value => inspected.push(value.status),
  });
  assert.equal(run.status, 'completed');
  assert.deepEqual(timeouts, [60000, 60000, 4000]);
  assert.deepEqual(waits, [30000, 30000]);
  assert.deepEqual(inspected, ['queued', 'in_progress', 'completed']);
});

test('polling rejects late successful responses and never requests again after deadline', async () => {
  const { pollWorkflowRun } = await helpers;
  let clock = 95, inspected = false;
  await assert.rejects(pollWorkflowRun(async timeout => {
    assert.equal(timeout, 5);
    clock = 101;
    return { status: 'completed', conclusion: 'success' };
  }, {
    deadline: 100, now: () => clock,
    wait: async () => assert.fail('No wait after late completion'),
    inspect: () => { inspected = true; },
  }), /within 110 minutes/);
  assert.equal(inspected, false);
  let reads = 0;
  clock = 90;
  await assert.rejects(pollWorkflowRun(async timeout => {
    assert.equal(timeout, 10);
    reads++;
    return { status: 'in_progress' };
  }, {
    deadline: 100, now: () => clock,
    wait: async duration => { assert.equal(duration, 10); clock = 100; },
    inspect: () => {},
  }), /within 110 minutes/);
  assert.equal(reads, 1);
});

test('remote green requires completed successful workflow, every required job, and the explicit skipped release', async () => {
  const { expectedRemoteJobs, assessRemoteJobs } = await helpers;
  const expected = expectedRemoteJobs(await workflow());
  const jobs = expected.map((entry, index) => ({ id: index + 1, name: entry.name, status: 'completed', conclusion: entry.conclusion }));
  assert.deepEqual(assessRemoteJobs(jobs, expected, 'success'), { success: true, problems: [] });
  for (const conclusion of ['failure', 'cancelled', 'timed_out', null]) {
    assert.equal(assessRemoteJobs(jobs, expected, conclusion).success, false);
  }
  for (let index = 0; index < jobs.length; index++) {
    assert.equal(assessRemoteJobs(jobs.filter((_, position) => position !== index), expected, 'success').success, false);
  }
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral', 'timed_out', null]) {
    assert.equal(assessRemoteJobs([{ ...jobs[0], conclusion }, ...jobs.slice(1)], expected, 'success').success, false);
  }
  assert.equal(assessRemoteJobs([{ ...jobs[0], status: 'in_progress' }, ...jobs.slice(1)], expected, 'success').success, false);
  assert.equal(assessRemoteJobs([...jobs, jobs[0]], expected, 'success').success, false);
  assert.equal(assessRemoteJobs([...jobs, { name: 'Unexpected skipped job', status: 'completed', conclusion: 'skipped' }], expected, 'success').success, false);
  assert.equal(assessRemoteJobs(jobs.map(job => job.conclusion === 'skipped' ? { ...job, conclusion: 'success' } : job), expected, 'success').success, false);
});

test('CLI options make local/remote explicit and prevent a filtered remote workflow', async () => {
  const { parseArguments, tailLines } = await helpers;
  assert.deepEqual(parseArguments([]), { help: true });
  assert.deepEqual(parseArguments(['--help']), { help: true });
  assert.deepEqual(parseArguments(['local', '--only', 'npm test']), { mode: 'local', only: 'npm test' });
  assert.deepEqual(parseArguments(['local', '--from', '7']), { mode: 'local', from: '7' });
  assert.deepEqual(parseArguments(['remote']), { mode: 'remote' });
  assert.deepEqual(parseArguments(['remote', '--ref', 'ci/preflight-review']), { mode: 'remote', ref: 'ci/preflight-review' });
  for (const args of [['remote', '--only', '7'], ['remote', '--from', '7'], ['local', '--ref', branch], ['local', '--from', '7', '--only', '8'], ['local', '--only'], ['local', '--unknown'], ['local', '--only', '1', '--only', '2'], ['push']]) {
    assert.throws(() => parseArguments(args));
  }
  assert.equal(tailLines('first\r\nsecond\r\nthird\r\n', 2), 'second\nthird');
});

test('failed log excerpts preserve early error context across stream chunks as well as the final tail', async () => {
  const { collectLogExcerpt } = await helpers;
  const text = ['setup', 'before', 'Error: first failure', 'after one', 'after two', 'after three', ...Array.from({ length: 100 }, (_, index) => `noise ${index}`), 'not ok 42', 'context', 'Timed out waiting for a terminal', ...Array.from({ length: 60 }, (_, index) => `cleanup ${index}`)].join('\r\n');
  const chunks = [];
  for (let index = 0; index < text.length; index += 7) chunks.push(Buffer.from(text.slice(index, index + 7)));
  const excerpt = await collectLogExcerpt(chunks);
  assert.match(excerpt, /setup\nbefore\nError: first failure\nafter one\nafter two\nafter three/);
  assert.match(excerpt, /not ok 42/);
  assert.match(excerpt, /Timed out waiting for a terminal/);
  assert.match(excerpt, /Log tail:/);
  assert.match(excerpt, /cleanup 59$/);
  const bounded = await collectLogExcerpt(Array.from({ length: 1000 }, (_, index) => `Error: ${index}\n`));
  assert.ok(bounded.length < 10000);
});

test('importing the CLI does not start processes, open a GUI, fetch credentials or access the network', async t => {
  const childProcess = require('node:child_process');
  const { syncBuiltinESMExports } = require('node:module');
  t.mock.method(childProcess, 'spawn', () => { throw new Error('Unexpected process launch'); });
  t.mock.method(childProcess, 'spawnSync', () => { throw new Error('Unexpected process launch'); });
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network'); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await import(pathToFileURL(path.join(__dirname, '../scripts/ci-preflight.mjs')).href);
});
