const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const helpers = import('../scripts/ci-preflight-core.mjs');
const source = fs.readFileSync(path.join(__dirname, '../.github/workflows/build-windows.yml'), 'utf8');
const workflow = async () => (await helpers).parseWorkflow(source);

// Exact Windows desktop steps from 9c7bd75, before introducing parallel shards, less the suites of the removed Claude-in-terminal view.
const originalDesktopSteps = [
  {
    "name": "Verify desktop with actual terminal button clicks",
    "run": "node scripts/retry.mjs npm run test:desktop -- --packaged"
  },
  {
    "name": "Verify local terminal restarts refresh Windows PATH without restarting the app",
    "run": "node scripts/retry.mjs npm run test:path-refresh -- --packaged"
  },
  {
    "name": "Verify animated project expansion and return",
    "run": "node scripts/verify-installer-payload.cjs\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n$installed = Get-Content -LiteralPath .test-output/installer-payload.json -Raw -Encoding UTF8 | ConvertFrom-Json\nnode scripts/retry.mjs node scripts/focus-motion-smoke.mjs --executable $installed.executable\n"
  },
  {
    "name": "Test GPU terminal renderer",
    "run": "node scripts/retry.mjs npm run test:gpu-terminal -- --packaged"
  },
  {
    "name": "Verify file operations and microphone UI with isolated test devices",
    "run": "node scripts/retry.mjs npm run test:workspace -- --packaged --slow-copy"
  },
  {
    "name": "Verify editing, path copying and independent split terminals",
    "run": "node scripts/retry.mjs npm run test:editor-terminals -- --packaged"
  },
  {
    "name": "Verify persistent themes, automatic editing and Markdown previews",
    "run": "node scripts/retry.mjs npm run test:themes-markdown -- --packaged"
  },
  {
    "name": "Verify synchronized lights, readable themes and quiet completed cards",
    "run": "node scripts/retry.mjs npm run test:visual -- --packaged"
  },
  {
    "name": "Verify internal navigation and removed external editor and manual completion actions",
    "run": "node scripts/retry.mjs npm run test:navigation -- --packaged"
  },
  {
    "name": "Verify Git status, history and explorer switching for local and SSH projects",
    "run": "node scripts/retry.mjs npm run test:git -- --packaged"
  },
  {
    "name": "Verify Command Prompt terminals report prompts, run agents and resume sessions",
    "run": "node scripts/retry.mjs npm run test:cmd -- --packaged"
  },
  {
    "name": "Verify image paths use text-only clipboard data and latest-copy ordering",
    "run": "node scripts/retry.mjs npm run test:clipboard -- --packaged"
  },
  {
    "name": "Verify liquid glass under terminal load and reduced transparency",
    "run": "node scripts/retry.mjs npm run test:material -- --packaged"
  },
  {
    "name": "Verify the model dashboard window, its filters, adoption and layouts",
    "run": "node scripts/retry.mjs npm run test:dashboard -- --packaged"
  },
  {
    "name": "Verify app-server question cards at the minimum window and exact validated answers",
    "run": "node scripts/retry.mjs npm run test:native-question -- --packaged"
  }
];

test('every original desktop step runs in exactly one shard with its entire command unchanged', async () => {
  const { localPlan } = await helpers;
  const parsed = await workflow();
  const actual = localPlan(parsed).filter(step => step.kind === 'gui');
  assert.equal(originalDesktopSteps.length, 15);
  assert.equal(actual.length, originalDesktopSteps.length + 3);
  const native = actual.filter(step => step.run?.includes('npm run test:native-session'));
  assert.equal(native.length, 2);
  assert.deepEqual(native.map(step => step.run), [
    'node scripts/retry.mjs npm run test:native-session -- --packaged',
    'node scripts/retry.mjs npm run test:native-session -- --packaged --runtime',
  ]);
  assert.ok(native.every(step => step.key.startsWith('windows-desktop/reading/')));
  const lead = actual.filter(step => step.run?.includes('scripts/lead-switch-smoke.mjs'));
  assert.equal(lead.length, 1);
  assert.deepEqual(lead[0].run.trim().split(/\r?\n/), [
    'npx --no-install vite build',
    'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
    'node scripts/retry.mjs node scripts/lead-switch-smoke.mjs',
  ]);
  assert.ok(lead[0].key.startsWith('windows-desktop/reading/'));
  assert.equal(actual.indexOf(lead[0]), actual.indexOf(native[1]) + 1);
  const screenshots = parsed.jobs['windows-desktop'].steps.find(step => step.name === 'Upload desktop test screenshots');
  assert.ok(screenshots.with.path.split(/\r?\n/).includes('.test-output/lead-switch-*/**/*.png'));
  for (const original of originalDesktopSteps) {
    const matches = actual.filter(step => step.name === original.name);
    assert.equal(matches.length, 1, original.name);
    assert.equal(matches[0].run, original.run, original.name);
    assert.ok(matches[0].key.startsWith('windows-desktop/'), original.name);
  }
  for (const { shard } of parsed.jobs['windows-desktop'].strategy.matrix.include) {
    assert.equal(actual.filter(step => step.key.startsWith(`windows-desktop/${shard}/`)).length, shard === 'reading' ? 7 : shard === 'terminals' ? 5 : 6);
  }
});

test('desktop shards consume the one Windows build with the same tools and environment, including the real installer payload', async () => {
  const parsed = await workflow();
  const build = parsed.jobs.windows;
  const desktop = parsed.jobs['windows-desktop'];
  assert.deepEqual(desktop.needs, ['reuse', 'windows']);
  assert.equal(desktop['runs-on'], build['runs-on']);
  assert.deepEqual(desktop.env, build.env);
  const tests = parsed.jobs['windows-tests'];
  assert.deepEqual(tests.env, build.env);
  for (const name of ['Set up Node.js', 'Install locked dependencies', 'Install Codex CLI for offline startup checks']) {
    const original = tests.steps.find(step => step.name === name);
    const { if: gate, ...selected } = desktop.steps.find(step => step.name === name);
    assert.equal(gate, 'contains(fromJSON(needs.windows.outputs.shards), matrix.shard)');
    assert.deepEqual(selected, original);
  }
  assert.equal(build.steps.filter(step => step.run === 'npm run dist').length, 1);
  assert.ok(!build.steps.some(step => /npm test|node --test|unit-shards|real-cli/.test(step.run || '')), 'the build job runs no test');
  assert.ok(build.steps.some(step => step.run === 'node scripts/verify-update-artifacts.cjs'));
  assert.ok(build.steps.some(step => step.name === 'Verify voice packaging'));
  assert.ok(!desktop.steps.some(step => /npm run dist|^npm test$/m.test(step.run || '')));
  const setup = desktop.steps.find(step => step.run === 'node scripts/build-ssh-askpass.cjs');
  assert.ok(setup, 'Fresh shards must compile file-clipboard.exe and ssh-askpass.exe for the test harness');
  assert.equal(setup.if, 'contains(fromJSON(needs.windows.outputs.shards), matrix.shard)');
  assert.ok(desktop.steps.indexOf(setup) < desktop.steps.findIndex(step => step.run?.includes('scripts/retry.mjs')));
  const upload = build.steps.find(step => step.with?.name === 'Agentrix-windows-unpacked');
  assert.equal(upload.with.path, 'release/win-unpacked/');
  assert.equal(upload.with['include-hidden-files'], true);
  const download = desktop.steps.find(step => step.with?.name === upload.with.name);
  assert.ok(download.uses.startsWith('actions/download-artifact@'));
  assert.equal(download.with.path, 'release/win-unpacked');
  const focus = desktop.steps.find(step => step.run?.includes('verify-installer-payload.cjs'));
  const installer = desktop.steps.find(step => step.with?.name === 'Agentrix-windows-x64');
  assert.equal(installer.if, focus.if);
  assert.equal(installer.with.path, 'release');
  const artifact = build.steps.find(step => step.with?.name === 'Agentrix-windows-x64');
  assert.equal(artifact.with.path, 'release/Agentrix-Setup-*.exe\nrelease/Agentrix-Setup-*.exe.blockmap\nrelease/latest.yml\nrelease/SHA256SUMS.txt\nrelease/BUILD-INFO.txt\n');
  assert.equal(artifact.with['retention-days'], 30);
  assert.ok(!Object.values(parsed.jobs).some(job => job.steps.some(step => step.uses?.startsWith('actions/cache@') && /node_modules/.test(step.with?.path || ''))));
});

test('each shard uploads screenshots under a unique name and workspace retains the release-flow artifact name', async () => {
  const parsed = await workflow();
  const desktop = parsed.jobs['windows-desktop'];
  const entries = desktop.strategy.matrix.include;
  assert.deepEqual(Object.keys(desktop.strategy.matrix), ['include']);
  assert.equal(new Set(entries.map(entry => entry.screenshots)).size, 3);
  const workspace = desktop.steps.find(step => step.run?.includes('npm run test:workspace'));
  const shard = entries.find(entry => workspace.if.startsWith(`matrix.shard == '${entry.shard}' &&`));
  assert.equal(shard.screenshots, 'desktop-test-screenshots');
  const screenshots = desktop.steps.find(step => step.with?.name === '${{ matrix.screenshots }}');
  assert.equal(screenshots.if, 'always()');
  assert.equal(screenshots.with['retention-days'], 7);
  assert.equal(screenshots.with['include-hidden-files'], true);
  assert.match(screenshots.with.path, /workspace-\*\/\*\.png/);
  assert.match(screenshots.with.path, /focus-motion-\*\/\*\.png/);
});

function evaluate(expression, { ref = 'refs/tags/v1.3.24', event = 'push', dryRun = false, fullMatrix = false, buildOnly = false, reused = false,
  builds = {}, reuse = 'success', cancelled = false } = {}) {
  const needs = Object.fromEntries(['windows', 'windows-tests', 'windows-desktop', 'upgrade-check', 'macos', 'linux', 'remote-linux'].map(id => [id, { result: builds[id] || 'success' }]));
  const onlyBuild = event === 'workflow_dispatch' && ref === 'refs/heads/beta' && buildOnly;
  const windowsOnly = onlyBuild || !fullMatrix && ((ref.startsWith('refs/tags/v') && ref.includes('-beta.')) || ref === 'refs/heads/beta');
  needs.reuse = { result: reuse, outputs: { 'run-id': reused ? '1234' : '', 'windows-only': String(windowsOnly), 'build-only': String(onlyBuild) } };
  return vm.runInNewContext(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, ''), {
    github: { ref, event_name: event }, inputs: { release_dry_run: dryRun, full_matrix: fullMatrix, build_only: buildOnly }, needs,
    env: { WINDOWS_ONLY: String(windowsOnly) }, contains: (value, part) => value.includes(part),
    startsWith: (value, prefix) => value.startsWith(prefix), always: () => true, cancelled: () => cancelled,
  });
}

test('release runs only for a version tag or explicit dry run, after every build/test succeeds or verified reuse', async () => {
  const { releaseJobCondition } = await helpers;
  const parsed = await workflow();
  assert.equal(parsed.jobs.release.if.replace(/\s+/g, ' ').trim(), releaseJobCondition);
  assert.deepEqual(new Set(parsed.jobs.release.needs), new Set(['reuse', 'windows', 'windows-tests', 'windows-desktop', 'upgrade-check', 'macos', 'linux', 'remote-linux']));
  assert.equal(evaluate(releaseJobCondition), true);
  for (const id of ['windows', 'windows-tests', 'windows-desktop', 'upgrade-check', 'macos', 'linux', 'remote-linux']) {
    for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(evaluate(releaseJobCondition, { builds: { [id]: result } }), false);
  }
  const skipped = Object.fromEntries(['windows', 'windows-tests', 'windows-desktop', 'macos', 'linux', 'remote-linux'].map(id => [id, 'skipped']));
  assert.equal(evaluate(releaseJobCondition, { reused: true, builds: skipped }), true);
  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.equal(evaluate(releaseJobCondition, { reused: true, builds: { ...skipped, 'upgrade-check': result } }), false, 'a reused build needs the upgrade check too');
  }
  assert.equal(evaluate(releaseJobCondition, { reused: true, reuse: 'failure' }), false);
  assert.equal(evaluate(releaseJobCondition, { reused: true, cancelled: true }), false);
  for (const event of ['push', 'pull_request', 'workflow_dispatch']) {
    assert.equal(evaluate(releaseJobCondition, { ref: 'refs/heads/main', event }), false);
  }
  for (const reused of [false, true]) {
    assert.equal(evaluate(releaseJobCondition, { ref: 'refs/heads/ci/preflight-test', event: 'workflow_dispatch', dryRun: true, reused }), true);
  }
  assert.equal(evaluate(releaseJobCondition, { ref: 'refs/heads/main', event: 'pull_request', dryRun: true }), false);
});

test('dry runs cannot create, upload or edit a release, even when dispatched on a tag', async () => {
  const { expectedRemoteJobs, releaseMutationCondition } = await helpers;
  const parsed = await workflow();
  assert.equal(parsed.on.workflow_dispatch.inputs.release_dry_run.type, 'boolean');
  assert.equal(parsed.on.workflow_dispatch.inputs.release_dry_run.default, false);
  const mutations = parsed.jobs.release.steps.filter(step => /gh release (?:create|upload|edit)/.test(step.run || ''));
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].if, releaseMutationCondition);
  assert.equal(evaluate(mutations[0].if), true);
  assert.equal(evaluate(mutations[0].if, { event: 'workflow_dispatch', dryRun: true }), false);
  assert.equal(evaluate(mutations[0].if, { ref: 'refs/heads/main', event: 'workflow_dispatch', dryRun: true }), false);
  delete mutations[0].if;
  assert.throws(() => expectedRemoteJobs(parsed), /Every release mutation/);
  mutations[0].if = "startsWith(github.ref, 'refs/tags/v')";
  assert.throws(() => expectedRemoteJobs(parsed), /Every release mutation/);
  mutations[0].if = releaseMutationCondition;
  parsed.jobs.release.steps.push({ name: 'Unexpected mutation', run: 'gh release create unsafe' });
  assert.throws(() => expectedRemoteJobs(parsed), /Every release mutation/);
});

test('beta tags and default beta dispatches run Windows only; full_matrix restores all platforms', async () => {
  const { windowsBetaCondition } = await helpers;
  const parsed = await workflow();
  assert.deepEqual(parsed.on.push.branches, ['main']);
  assert.deepEqual(parsed.on.push.tags, ['v*']);
  assert.deepEqual(parsed.on.pull_request.branches, ['main']);
  assert.deepEqual(parsed.on.workflow_dispatch.inputs.full_matrix, {
    description: 'Run all platforms on beta before a stable release', type: 'boolean', default: false,
  });
  assert.equal(parsed.jobs.reuse.env.WINDOWS_ONLY, '${{ ' + windowsBetaCondition + ' }}');
  assert.equal(parsed.jobs.reuse.outputs['windows-only'], '${{ steps.policy.outputs.windows-only }}');
  const policy = parsed.jobs.reuse.steps.find(step => step.id === 'policy');
  assert.match(policy.run, /windows-only=\$WINDOWS_ONLY/);
  assert.match(policy.run, /build-only=\$BUILD_ONLY/);
  const selection = parsed.jobs.reuse.steps.find(step => step.id === 'select');
  const required = selection.env.REQUIRED_JOBS.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  for (const [context, windowsOnly] of [
    [{ ref: 'refs/tags/v8.2.7-beta.12' }, true],
    [{ ref: 'refs/tags/v8.2.7-beta.12', event: 'workflow_dispatch', fullMatrix: true }, false],
    [{ ref: 'refs/heads/beta', event: 'workflow_dispatch' }, true],
    [{ ref: 'refs/heads/beta', event: 'push' }, true],
    [{ ref: 'refs/heads/beta', event: 'workflow_dispatch', fullMatrix: true }, false],
    [{ ref: 'refs/tags/v8.2.7' }, false],
    [{ ref: 'refs/tags/v8.2.7-rc.1' }, false],
    [{ ref: 'refs/heads/main' }, false],
    [{ ref: 'refs/pull/1/merge', event: 'pull_request' }, false],
    [{ ref: 'refs/heads/feature-beta.test', event: 'workflow_dispatch' }, false],
  ]) {
    assert.equal(evaluate(windowsBetaCondition, context), windowsOnly, JSON.stringify(context));
    const jobs = JSON.parse(evaluate(required, context));
    assert.equal(jobs.length, windowsOnly ? 11 : 15);
    for (const id of ['windows', 'windows-tests', 'windows-desktop']) assert.equal(evaluate(parsed.jobs[id].if, context), true);
    for (const id of ['macos', 'linux', 'remote-linux']) assert.equal(evaluate(parsed.jobs[id].if, context), !windowsOnly);
    for (const id of ['windows', 'windows-tests', 'windows-desktop', 'macos', 'linux', 'remote-linux']) {
      assert.equal(evaluate(parsed.jobs[id].if, { ...context, reused: true }), false);
    }
  }
});

test('beta release accepts skipped platforms but still requires every Windows job; stable and full_matrix require all platforms', async () => {
  const parsed = await workflow();
  const skipped = { macos: 'skipped', linux: 'skipped', 'remote-linux': 'skipped' };
  const beta = { ref: 'refs/tags/v8.2.7-beta.12', builds: skipped };
  assert.equal(evaluate(parsed.jobs.release.if, beta), true);
  for (const id of ['windows', 'windows-tests', 'windows-desktop', 'upgrade-check']) {
    for (const result of ['failure', 'cancelled', 'skipped']) {
      assert.equal(evaluate(parsed.jobs.release.if, { ...beta, builds: { ...skipped, [id]: result } }), false);
    }
  }
  const dispatch = { ref: 'refs/heads/beta', event: 'workflow_dispatch', dryRun: true, builds: skipped };
  assert.equal(evaluate(parsed.jobs.release.if, dispatch), true);
  assert.equal(evaluate(parsed.jobs.release.if, { ...dispatch, fullMatrix: true }), false);
  assert.equal(evaluate(parsed.jobs.release.if, { builds: skipped }), false);
  assert.equal(evaluate(parsed.jobs.release.if, { ...beta, cancelled: true }), false);
});

test('reuse is queried only for main pushes, version tags and requested dry runs, with a full-build fallback', async () => {
  const { expectedRemoteJobs } = await helpers;
  const parsed = await workflow();
  const selection = parsed.jobs.reuse.steps.find(step => step.id === 'select');
  assert.equal(evaluate(selection.if, { ref: 'refs/heads/main' }), true);
  assert.equal(evaluate(selection.if), true);
  assert.equal(evaluate(selection.if, { ref: 'refs/heads/ci/preflight-test', event: 'workflow_dispatch' }), false);
  assert.equal(evaluate(selection.if, { ref: 'refs/heads/ci/preflight-test', event: 'workflow_dispatch', dryRun: true }), true);
  assert.equal(evaluate(selection.if, { ref: 'refs/pull/1/merge', event: 'pull_request' }), false);
  const requiredJobs = selection.env.REQUIRED_JOBS.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  assert.deepEqual(JSON.parse(evaluate(requiredJobs)), expectedRemoteJobs(parsed).filter(job => job.name !== parsed.jobs.release.name).map(job => job.name));
  assert.equal(parsed.jobs.reuse.permissions.actions, 'read');
  assert.equal(parsed.jobs.reuse.permissions.contents, 'read');
  for (const id of ['windows', 'windows-tests', 'windows-desktop', 'remote-linux', 'macos', 'linux']) {
    assert.equal(parsed.jobs[id].if, "needs.reuse.outputs['run-id'] == ''" +
      (['remote-linux', 'macos', 'linux'].includes(id) ? " && needs.reuse.outputs['windows-only'] != 'true'" : id !== 'windows' ? " && needs.reuse.outputs['build-only'] != 'true'" : ''));
    assert.equal(evaluate(parsed.jobs[id].if), true);
    assert.equal(evaluate(parsed.jobs[id].if, { reused: true }), false);
  }
  assert.equal(selection.run, 'node scripts/ci-select-build.mjs');
  assert.equal(parsed.jobs.reuse.outputs['artifact-ids'], '${{ steps.select.outputs.artifact-ids }}');
});

test('build-only is confined to beta dispatches and a beta tag can publish reuse with all build jobs skipped', async () => {
  const parsed = await workflow(), { buildOnlyCondition } = await helpers;
  assert.deepEqual(parsed.on.workflow_dispatch.inputs.build_only, {
    description: 'Build Windows artifacts without tests on beta only', type: 'boolean', default: false,
  });
  assert.equal(parsed.jobs.reuse.env.BUILD_ONLY, '${{ ' + buildOnlyCondition + ' }}');
  assert.equal(parsed.jobs.reuse.outputs['build-only'], '${{ steps.policy.outputs.build-only }}');
  const beta = { ref: 'refs/heads/beta', event: 'workflow_dispatch', buildOnly: true };
  assert.equal(evaluate(buildOnlyCondition, beta), true);
  const required = parsed.jobs.reuse.steps.find(step => step.id === 'select').env;
  for (const ref of ['refs/heads/main', 'refs/tags/v8.2.7', 'refs/tags/v8.2.7-beta.1', 'refs/heads/feature']) {
    assert.equal(evaluate(buildOnlyCondition, { ...beta, ref }), false);
  }
  assert.equal(evaluate(buildOnlyCondition, { ...beta, event: 'push' }), false);
  assert.equal(evaluate(buildOnlyCondition, { ...beta, buildOnly: false }), false);
  for (const fullMatrix of [false, true]) {
    for (const id of ['windows-tests', 'windows-desktop', 'remote-linux', 'macos', 'linux']) {
      assert.equal(evaluate(parsed.jobs[id].if, { ...beta, fullMatrix }), false, id);
    }
    assert.equal(evaluate(parsed.jobs.windows.if, { ...beta, fullMatrix }), true);
  }
  const skipped = ['Select affected tests from a verified full beta baseline', 'Upload affected test evidence', 'Upload the desktop test build'];
  for (const name of skipped) {
    const step = parsed.jobs.windows.steps.find(step => step.name === name);
    // Short-circuit before evaluating affected outputs, which do not exist in this mode.
    assert.equal(evaluate(step.if, beta), false, name);
  }
  for (const name of ['Install locked dependencies', 'Build Windows installer', 'Verify installer and automatic update metadata',
    'Verify voice packaging', 'Create checksum and build notes', 'Upload verified executable']) {
    assert.equal(parsed.jobs.windows.steps.find(step => step.name === name).if, undefined, name);
  }
  const tag = { ref: 'refs/tags/v8.2.7-beta.1', reused: true,
    builds: Object.fromEntries(parsed.jobs.release.needs.filter(id => !['reuse', 'upgrade-check'].includes(id)).map(id => [id, 'skipped'])) };
  assert.equal(evaluate(required.ALLOW_BUILD_ONLY, tag), true);
  assert.equal(evaluate(required.ALLOW_BUILD_ONLY, { ref: 'refs/heads/main' }), false);
  assert.equal(evaluate(required.ALLOW_BUILD_ONLY, { ref: 'refs/tags/v8.2.7' }), false);
  assert.equal(evaluate(parsed.jobs.release.if, tag), true, 'always() permits the skipped needs after verified reuse');
  assert.equal(evaluate(parsed.jobs.release.if, { ...tag, reused: false }), false);
  assert.equal(evaluate(parsed.jobs.release.if, { ...tag, reuse: 'failure' }), false);
  assert.equal(parsed.jobs.reuse.needs, undefined, 'reuse runs before the jobs it can skip');
  assert.deepEqual(parsed.jobs.release.needs, ['reuse', 'windows', 'windows-tests', 'windows-desktop', 'upgrade-check', 'macos', 'linux', 'remote-linux']);
});

test('the upgrade check updates each older version on its own runner, for a new, a reused and a build-only installer', async () => {
  const job = (await workflow()).jobs['upgrade-check'];
  assert.deepEqual(job.needs, ['reuse', 'windows']);
  assert.deepEqual(job.strategy, { 'fail-fast': false, matrix: { include: [{ from: 'v1.7.4' }, { from: 'v1.7.5-beta.2' }, { from: 'v1.7.5-beta.5', mode: '--all-users' }] } });
  assert.equal(job['runs-on'], 'windows-latest');
  assert.deepEqual(job.continues, ["needs.reuse.result == 'success'"]);
  const beta = { ref: 'refs/heads/beta', event: 'workflow_dispatch' };
  for (const context of [{}, beta, { ...beta, buildOnly: true }, { reused: true, builds: { windows: 'skipped' } }]) assert.equal(evaluate(job.if, context), true);
  for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(evaluate(job.if, { builds: { windows: result } }), false);
  const download = job.steps.find(step => step.uses?.startsWith('actions/download-artifact@')).with;
  assert.equal(download.name, 'Agentrix-windows-x64');
  assert.equal(download['run-id'], "${{ needs.reuse.outputs['run-id'] || github.run_id }}");
  assert.ok(job.steps.some(step => step.run?.startsWith('npm ci --ignore-scripts')), 'the script needs js-yaml and playwright-core');
  const [check, upload] = job.steps.slice(-2);
  assert.equal(upload.if, 'failure()');
  assert.match(upload.uses, /^actions\/upload-artifact@/);
  assert.equal(upload.with.path, '${{ runner.temp }}/upgrade-check-report');
  assert.match(upload.with.name, /\$\{\{ matrix\.from \}\}/, 'one name per job');
  assert.match(check.run, /^node scripts\/upgrade-check\.mjs --installer "release\/Agentrix-Setup-\$version-x64\.exe" --from \$\{\{ matrix\.from \}\} \$\{\{ matrix\.mode \}\}$/m);
});

test('release downloads the four pinned artifact IDs in one step and verifies their hashes and version', async () => {
  const parsed = await workflow();
  const release = parsed.jobs.release;
  const downloads = release.steps.filter(step => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(downloads.length, 1);
  const download = downloads[0];
  assert.equal(download.with['artifact-ids'], "${{ needs.reuse.outputs['artifact-ids'] || steps.artifacts.outputs['artifact-ids'] }}");
  assert.equal(download.with['merge-multiple'], true);
  assert.equal(download.with.name, undefined);
  assert.equal(download.with.pattern, undefined);
  assert.equal(download.with['run-id'], "${{ needs.reuse.outputs['run-id'] || github.run_id }}");
  assert.equal(download.with['github-token'], '${{ github.token }}');
  assert.equal(download.with.path, 'release-assets');
  const current = release.steps.find(step => step.id === 'artifacts');
  assert.equal(current.if, "needs.reuse.outputs['run-id'] == ''");
  assert.equal(current.run, 'node scripts/ci-select-build.mjs --current-run');
  assert.equal(current.env.WINDOWS_ONLY, "${{ contains(steps.version.outputs.version, '-beta.') }}");
  assert.ok(release.steps.indexOf(current) < release.steps.indexOf(download));
  assert.equal(release.permissions.actions, 'read');
  const version = release.steps.find(step => step.id === 'version');
  assert.match(version.run, /require\('\.\/package\.json'\)\.version/);
  assert.match(version.run, /test "\$GITHUB_REF_NAME" = "v\$version"/);
  assert.ok(!release.steps.some(step => /npm ci/.test(step.run || '')));
  assert.ok(release.steps.some(step => step.uses?.startsWith('actions/checkout@')));
  assert.equal(release.steps.find(step => step.uses?.startsWith('actions/setup-node@')).with['node-version'], '24');
  const verify = release.steps.find(step => step.name === 'Verify release assets and prepare notes');
  assert.match(verify.run, /changes=\$\(node scripts\/release-notes\.mjs --version "\$RELEASE_VERSION"\)/);
  assert.match(verify.run, /\$changes\n/);
  for (const file of ['SHA256SUMS.txt', 'SHA256SUMS-mac.txt', 'SHA256SUMS-linux-x64.txt', 'SHA256SUMS-linux-arm64.txt']) assert.ok(verify.run.includes(file));
  assert.match(verify.run, /tr -d '\\r' < BUILD-INFO\.txt \| grep -Fx "Commit: \$GITHUB_SHA"/);
  assert.doesNotMatch(verify.run, /test "\$RELEASE_TAG" = "v\$RELEASE_VERSION"/);
  assert.match(verify.run, /cat release-assets.txt\n\s*cat release-notes.md/);
  assert.ok(Object.values(verify.env).every(value => !String(value).includes('needs.windows.outputs')));
  assert.equal(release.env.RELEASE_DRY_RUN, "${{ github.event_name == 'workflow_dispatch' && inputs.release_dry_run }}");
  assert.ok(release.steps.every(step => !Object.hasOwn(step.env || {}, 'RELEASE_DRY_RUN')));
});

test('the release shell verifies and lists Windows-only beta assets and keeps stable assets and installation instructions', async t => {
  const bash = process.env.AGENTRIX_TEST_BASH || 'bash';
  if (spawnSync(bash, ['--version'], { encoding: 'utf8' }).status !== 0) return t.skip('Bash is unavailable.');
  const parsed = await workflow();
  const verify = parsed.jobs.release.steps.find(step => step.name === 'Verify release assets and prepare notes');
  const publish = parsed.jobs.release.steps.find(step => step.name === 'Publish verified release assets');
  assert.match(publish.run, /flags=\(--prerelease --latest=false\)/);
  const { createHash } = require('node:crypto');
  for (const beta of [true, false]) {
    await t.test(beta ? 'Windows beta' : 'full stable release', () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-release-assets-'));
      t.after(async () => { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
      const assets = path.join(directory, 'release-assets');
      fs.mkdirSync(assets);
      const version = beta ? '8.2.7-beta.12' : '8.2.7';
      const installer = `Agentrix-Setup-${version}-x64.exe`;
      const archive = `Agentrix-${version}-mac-arm64.zip`, image = `Agentrix-${version}-mac-arm64.dmg`;
      const groups = {
        'SHA256SUMS.txt': [installer, `${installer}.blockmap`, 'latest.yml'],
        ...(!beta && {
          'SHA256SUMS-mac.txt': [image, archive],
          'SHA256SUMS-linux-x64.txt': [`Agentrix-${version}-x86_64.AppImage`, `Agentrix-${version}-x86_64.AppImage.zsync`, `Agentrix-${version}-linux-x64.tar.xz`],
          'SHA256SUMS-linux-arm64.txt': [`Agentrix-${version}-arm64.AppImage`, `Agentrix-${version}-arm64.AppImage.zsync`, `Agentrix-${version}-linux-arm64.tar.xz`],
        }),
      };
      for (const [manifest, files] of Object.entries(groups)) {
        for (const file of files) fs.writeFileSync(path.join(assets, file), file);
        fs.writeFileSync(path.join(assets, manifest), files.map(file => `${createHash('sha256').update(file).digest('hex')}  ${file}\n`).join(''));
      }
      const sha = 'a'.repeat(40);
      fs.writeFileSync(path.join(assets, 'BUILD-INFO.txt'), `Agentrix\r\nCommit: ${sha}\r\n`);
      const run = () => spawnSync(bash, ['--noprofile', '--norc', '-c', verify.run.replace(
        'node scripts/release-notes.mjs', 'node "$AGENTRIX_RELEASE_NOTES_SCRIPT"')], {
        cwd: directory, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, RELEASE_VERSION: version, RELEASE_INSTALLER: installer, MAC_ARCHIVE: archive, MAC_IMAGE: image,
          GITHUB_SHA: sha, GH_REPO: 'owner/Agentrix', BUILD_RUN_ID: '101', RELEASE_TAG: `v${version}`, RELEASE_DRY_RUN: 'true',
          AGENTRIX_RELEASE_NOTES_SCRIPT: path.join(__dirname, '../scripts/release-notes.mjs') },
      });
      const result = run();
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const list = fs.readFileSync(path.join(assets, 'release-assets.txt'), 'utf8').trim().split(/\r?\n/);
      assert.deepEqual(new Set(list), new Set([...Object.keys(groups), ...Object.values(groups).flat(), ...(!beta ? ['BUILD-INFO.txt'] : [])]));
      const notes = fs.readFileSync(path.join(assets, 'release-notes.md'), 'utf8');
      if (beta) {
        assert.match(notes, /^\*\*Windows test build:\*\*/);
        assert.match(notes, /\*\*Windows:\*\* install \*\*Agentrix-Setup-8\.2\.7-beta\.12-x64\.exe\*\*/);
        assert.doesNotMatch(notes, /install-macos\.sh|\*\*macOS|\*\*Linux|chmod \+x|xattr -dr/);
      } else {
        assert.match(notes, /^The Windows x64 installer of Kapelo, a macOS edition for Apple silicon, and Linux editions for x64 and arm64\./);
        assert.match(notes, /install-macos\.sh \| bash/);
        assert.match(notes, /\*\*Linux \(x64 and arm64\):\*\*.*\*\*Agentrix-8\.2\.7-x86_64\.AppImage\*\* or \*\*Agentrix-8\.2\.7-arm64\.AppImage\*\*.*AppImageUpdate/);
        assert.equal(list.length, 16);
      }
      // Every platform's manifest is actually checked, including Windows in the beta branch.
      for (const files of Object.values(groups)) {
        const file = path.join(assets, files[0]);
        fs.writeFileSync(file, 'corrupt payload');
        assert.notEqual(run().status, 0, files[0]);
        fs.writeFileSync(file, files[0]);
      }
      fs.writeFileSync(path.join(assets, 'BUILD-INFO.txt'), `Commit: ${'b'.repeat(40)}\r\n`);
      assert.notEqual(run().status, 0, 'Reject artifacts from a different commit.');
    });
  }
});

test('Linux AppImages are named without "linux", carry update information and ship a checked .zsync', async () => {
  const { build } = require('../package.json');
  assert.equal(build.appImage.artifactName, 'Agentrix-${version}-${arch}.${ext}');
  assert.equal(build.linux.artifactName, 'Agentrix-${version}-linux-${arch}.${ext}', 'the tar.xz keeps its name');
  const steps = (await workflow()).jobs.linux.steps;
  const index = name => {
    const at = steps.findIndex(step => step.name === name);
    assert.ok(at >= 0, name);
    return at;
  };
  const version = steps.find(step => step.id === 'version').run;
  assert.ok(version.includes('echo "image=Agentrix-$version-$image_arch.AppImage"'));
  assert.ok(version.includes('echo "update=gh-releases-zsync|noeigenstate|Agentrix|latest|Agentrix-*-$image_arch.AppImage.zsync"'));
  const embed = steps[index('Embed update information and create the zsync file')];
  for (const name of ['APPIMAGETOOL_SHA256', 'RUNTIME_SHA256']) {
    assert.match(embed.env[name], /^\$\{\{ matrix\.arch == 'x64' && '[0-9a-f]{64}' \|\| '[0-9a-f]{64}' \}\}$/, `${name} is pinned for both processors`);
  }
  assert.ok(embed.run.includes('https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-$TOOL_ARCH.AppImage'));
  assert.ok(embed.run.includes('https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-$TOOL_ARCH'));
  assert.ok(embed.run.indexOf('sha256sum --check --strict') < embed.run.indexOf('chmod +x "$tools/appimagetool"'), 'downloads are verified before they run');
  assert.match(embed.run, /appimagetool" --runtime-file "\$tools\/runtime" -u "\$UPDATE_INFORMATION"/);
  const extract = embed.run.indexOf('--appimage-extract'), remove = embed.run.indexOf('rm -f "$IMAGE"');
  assert.ok(extract < remove && remove < embed.run.indexOf('$tools/appimagetool" --runtime-file'), 'the old image is removed after unpacking, before packing');
  assert.ok(embed.run.includes('test -s "$IMAGE.zsync"'));
  assert.ok(embed.run.includes('--appimage-updateinformation) == "$UPDATE_INFORMATION"'));
  // The image is final before anything tests, checksums or uploads it.
  const at = index('Embed update information and create the zsync file');
  assert.ok(index('Build the AppImage and tar.xz') < at);
  for (const name of ['Verify the AppImage starts and keeps its environment out of terminals', 'Create checksums and build notes', 'Upload verified app']) {
    assert.ok(at < index(name), name);
  }
  assert.ok(steps[index('Create checksums and build notes')].run.includes('"${{ steps.version.outputs.image }}.zsync"'));
  assert.ok(steps[index('Upload verified app')].with.path.includes('release/${{ steps.version.outputs.image }}.zsync'));
});

test('release commit verification accepts Windows CRLF build notes and rejects a different commit', { skip: process.platform === 'win32' }, async () => {
  const release = (await workflow()).jobs.release;
  const verify = release.steps.find(step => step.name === 'Verify release assets and prepare notes');
  const check = verify.run.split('\n').find(line => line.includes('grep -Fx "Commit: $GITHUB_SHA"'));
  const command = check.replace(' < BUILD-INFO.txt', '');
  const sha = 'a'.repeat(40);
  const run = commit => spawnSync('bash', ['-c', command], {
    input: `Agentrix — Windows x64 installer\r\nCommit: ${commit}\r\n`, encoding: 'utf8', env: { ...process.env, GITHUB_SHA: sha },
  });
  assert.equal(run(sha).status, 0);
  assert.equal(run('b'.repeat(40)).status, 1);
});

async function reuseFixture() {
  const { expectedRemoteJobs, installerArtifacts } = await helpers;
  const requiredJobs = expectedRemoteJobs(await workflow()).filter(job => job.conclusion === 'success').map(job => job.name);
  const repository = 'owner/Agentrix', sha = 'a'.repeat(40), runId = 500;
  const run = { id: 101, head_sha: sha, workflow_id: 7, path: '.github/workflows/build-windows.yml', run_attempt: 1,
    repository: { full_name: repository }, head_repository: { full_name: repository },
    event: 'workflow_dispatch', status: 'completed', conclusion: 'success' };
  const jobs = requiredJobs.map(name => ({ name, status: 'completed', conclusion: 'success' }));
  const artifacts = installerArtifacts.map((name, index) => ({ id: index + 1001, name, size_in_bytes: 100, expired: false,
    expires_at: '2026-11-10T00:00:00Z', workflow_run: { id: run.id, head_sha: sha } }));
  const data = { current: { ...run, id: runId }, runs: [run], byRun: { [run.id]: { jobs, artifacts } }, checked: {} };
  const reads = [];
  const read = async endpoint => {
    reads.push(endpoint);
    const url = new URL(endpoint, 'https://api.github.com');
    assert.ok(url.pathname.startsWith(`/repos/${repository}/actions/`));
    const match = /\/runs\/(\d+)(?:\/(jobs|artifacts))?$/.exec(url.pathname);
    if (match) {
      const id = Number(match[1]), key = match[2];
      if (key) {
        if (key === 'jobs') assert.equal(url.searchParams.get('filter'), 'latest');
        return structuredClone({ [key]: data.byRun[id][key], total_count: data.byRun[id][key].length });
      }
      return structuredClone(id === runId ? data.current : data.checked[id] || data.runs.find(candidate => candidate.id === id));
    }
    assert.equal(url.pathname, `/repos/${repository}/actions/workflows/build-windows.yml/runs`);
    assert.equal(url.searchParams.get('head_sha'), sha);
    assert.equal(url.searchParams.get('status'), 'success');
    return structuredClone({ workflow_runs: data.runs, total_count: data.runs.length });
  };
  return { data, reads, read, options: { repository, sha, runId, requiredJobs, now: () => Date.parse('2026-11-01T00:00:00Z') } };
}

test('reuse accepts only completed successful dispatch/push runs of this workflow, repository and exact commit', async () => {
  const { findReusableRun } = await helpers;
  for (const event of ['workflow_dispatch', 'push']) {
    const fixture = await reuseFixture();
    fixture.data.runs[0].event = event;
    fixture.data.runs[0].path += '@refs/heads/main';
    assert.deepEqual(await findReusableRun(fixture.read, fixture.options), { runId: 101, artifactIds: [1001, 1002, 1003, 1004] });
  }
  const invalid = [
    { id: 500 }, { id: '101' }, { run_attempt: undefined }, { head_sha: 'b'.repeat(40) }, { workflow_id: 8 },
    { path: '.github/workflows/other.yml' }, { event: 'pull_request' }, { event: 'pull_request_target' },
    { head_repository: { full_name: 'fork/Agentrix' } }, { repository: { full_name: 'fork/Agentrix' } },
    { head_repository: null }, { status: 'in_progress' }, { conclusion: 'failure' }, { conclusion: 'cancelled' },
  ];
  for (const change of invalid) {
    const fixture = await reuseFixture();
    Object.assign(fixture.data.runs[0], change);
    assert.equal(await findReusableRun(fixture.read, fixture.options), null, JSON.stringify(change));
    assert.ok(!fixture.reads.some(endpoint => endpoint.includes('/jobs?')));
  }
});

test('reuse rejects missing, duplicated, failed or skipped required jobs, including reuse-of-reuse runs', async () => {
  const { findReusableRun } = await helpers;
  for (let index = 0; index < 14; index++) {
    for (const result of ['missing', 'failure', 'skipped', 'cancelled', 'in_progress', 'duplicate']) {
      const fixture = await reuseFixture();
      const jobs = fixture.data.byRun[101].jobs;
      if (result === 'missing') jobs.splice(index, 1);
      else if (result === 'duplicate') jobs.push(jobs[index]);
      else if (result === 'in_progress') jobs[index].status = result;
      else jobs[index].conclusion = result;
      assert.equal(await findReusableRun(fixture.read, fixture.options), null, `${index}: ${result}`);
    }
  }
});

test('reuse rejects any missing, expired, empty or mismatched installer artifact', async () => {
  const { findReusableRun } = await helpers;
  for (let index = 0; index < 4; index++) {
    for (const change of [null, { expired: true }, { expires_at: '2026-10-31T00:00:00Z' }, { expires_at: 'invalid' },
      { id: undefined }, { id: '1001' }, { id: 0 }, { size_in_bytes: 0 },
      { workflow_run: { id: 102, head_sha: 'a'.repeat(40) } }, { workflow_run: { id: 101, head_sha: 'b'.repeat(40) } }]) {
      const fixture = await reuseFixture();
      const artifacts = fixture.data.byRun[101].artifacts;
      if (change) Object.assign(artifacts[index], change);
      else artifacts.splice(index, 1);
      assert.equal(await findReusableRun(fixture.read, fixture.options), null, `${index}: ${JSON.stringify(change)}`);
    }
  }
  const fixture = await reuseFixture();
  fixture.data.byRun[101].artifacts.push(fixture.data.byRun[101].artifacts[0]);
  assert.equal(await findReusableRun(fixture.read, fixture.options), null);
});

test('reuse requires at least an hour of artifact lifetime and four distinct IDs', async () => {
  const { findReusableRun } = await helpers;
  for (let index = 0; index < 4; index++) {
    const fixture = await reuseFixture();
    fixture.data.byRun[101].artifacts[index].expires_at = new Date(fixture.options.now() + 60 * 60_000 - 1).toISOString();
    assert.equal(await findReusableRun(fixture.read, fixture.options), null);
  }
  const fixture = await reuseFixture();
  for (const artifact of fixture.data.byRun[101].artifacts) artifact.expires_at = new Date(fixture.options.now() + 60 * 60_000).toISOString();
  assert.deepEqual(await findReusableRun(fixture.read, fixture.options), { runId: 101, artifactIds: [1001, 1002, 1003, 1004] });
  fixture.data.byRun[101].artifacts[1].id = 1001;
  assert.equal(await findReusableRun(fixture.read, fixture.options), null);
});

test('selection retains the original immutable IDs when names are replaced after artifact inspection', async () => {
  const { findReusableRun } = await helpers;
  const fixture = await reuseFixture();
  const read = async endpoint => {
    const result = await fixture.read(endpoint);
    if (endpoint.endsWith('/actions/runs/101')) {
      for (const artifact of fixture.data.byRun[101].artifacts) artifact.id += 1000;
    }
    return result;
  };
  assert.deepEqual(await findReusableRun(read, fixture.options), { runId: 101, artifactIds: [1001, 1002, 1003, 1004] });
  assert.deepEqual(fixture.data.byRun[101].artifacts.map(artifact => artifact.id), [2001, 2002, 2003, 2004]);
});

test('the extracted selector returns IDs for reuse and selects only current-run artifacts after a full build', async () => {
  const { selectBuild } = await import('../scripts/ci-select-build.mjs');
  const fixture = await reuseFixture();
  for (const artifact of fixture.data.byRun[101].artifacts) artifact.expires_at = '2099-11-10T00:00:00Z';
  const env = { GITHUB_REPOSITORY: fixture.options.repository, GITHUB_SHA: fixture.options.sha,
    GITHUB_RUN_ID: String(fixture.options.runId), REQUIRED_JOBS: JSON.stringify(fixture.options.requiredJobs) };
  assert.deepEqual(await selectBuild({ read: fixture.read, env }), { runId: 101, artifactIds: [1001, 1002, 1003, 1004] });
  fixture.data.byRun[500] = { artifacts: fixture.data.byRun[101].artifacts.map(artifact => ({
    ...artifact, id: artifact.id + 1000, workflow_run: { id: 500, head_sha: fixture.options.sha },
  })) };
  fixture.reads.length = 0;
  assert.deepEqual(await selectBuild({ currentRun: true, read: fixture.read, env }), { runId: 500, artifactIds: [2001, 2002, 2003, 2004] });
  assert.equal(fixture.reads.length, 1);
  assert.match(fixture.reads[0], /\/runs\/500\/artifacts\?/);
  fixture.data.byRun[500].artifacts.pop();
  await assert.rejects(selectBuild({ currentRun: true, read: fixture.read, env }), /no complete, unexpired installer artifacts/);
  assert.equal(await selectBuild({ read: () => { throw new Error('Private credential-bearing failure'); }, env }), null);
});

test('selector CLI falls back with empty outputs on lookup failure but fails current-run selection without leaking errors', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-ci-select-build-'));
  t.after(async () => { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const output = path.join(directory, 'reuse-output');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path')), PATH: '',
    GH_TOKEN: 'private-test-token', GITHUB_REPOSITORY: 'owner/Agentrix', GITHUB_SHA: 'a'.repeat(40),
    GITHUB_RUN_ID: '500', REQUIRED_JOBS: '["Required build"]', GITHUB_OUTPUT: output };
  const script = path.join(__dirname, '../scripts/ci-select-build.mjs');
  const reuse = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
  assert.equal(reuse.status, 0, reuse.stderr);
  assert.equal(fs.readFileSync(output, 'utf8'), 'run-id=\nartifact-ids=\n');
  assert.match(reuse.stdout, /Building and testing this commit/);
  const currentOutput = path.join(directory, 'current-output');
  const current = spawnSync(process.execPath, [script, '--current-run'], { env: { ...env, GITHUB_OUTPUT: currentOutput }, encoding: 'utf8' });
  assert.equal(current.status, 1);
  assert.equal(fs.existsSync(currentOutput), false);
  assert.equal(current.stderr.trim(), 'Unable to select the verified installer artifacts.');
  for (const result of [reuse, current]) assert.doesNotMatch(result.stdout + result.stderr, /private-test-token|ENOENT|execFileSync/);
});

test('reuse checks later candidates and paginates jobs before accepting a complete build', async () => {
  const { findReusableRun } = await helpers;
  const fixture = await reuseFixture();
  fixture.data.runs.unshift({ ...fixture.data.runs[0], id: 102 });
  fixture.data.byRun[102] = { jobs: [] };
  const jobs = fixture.data.byRun[101].jobs;
  const read = async endpoint => {
    const url = new URL(endpoint, 'https://api.github.com');
    if (url.pathname.endsWith('/101/jobs')) {
      const page = Number(url.searchParams.get('page'));
      return { total_count: jobs.length, jobs: page === 1 ? jobs.slice(0, 4) : jobs.slice(4) };
    }
    return fixture.read(endpoint);
  };
  assert.deepEqual(await findReusableRun(read, fixture.options), { runId: 101, artifactIds: [1001, 1002, 1003, 1004] });
});

test('reuse rejects a rerun started during inspection and fails closed on incomplete API responses', async () => {
  const { findReusableRun } = await helpers;
  for (const change of [{ status: 'in_progress' }, { run_attempt: 2 }, { id: 102 }, { conclusion: 'failure' }]) {
    const fixture = await reuseFixture();
    fixture.data.checked[101] = { ...fixture.data.runs[0], ...change };
    assert.equal(await findReusableRun(fixture.read, fixture.options), null);
  }
  const fixture = await reuseFixture();
  fixture.data.current.path = '.github/workflows/other.yml';
  await assert.rejects(findReusableRun(fixture.read, fixture.options), /Current workflow identity/);
  await assert.rejects(findReusableRun(fixture.read, { ...fixture.options, requiredJobs: [] }), /nonempty/);
  const incomplete = await reuseFixture();
  await assert.rejects(findReusableRun(endpoint => endpoint.includes('/jobs?') ? { jobs: [] } : incomplete.read(endpoint), incomplete.options), /Incomplete jobs response/);
  await assert.rejects(findReusableRun(endpoint => endpoint.includes('/jobs?') ? { jobs: [], total_count: 9 } : incomplete.read(endpoint), incomplete.options), /Incomplete jobs pagination/);
});

const shards = import('../scripts/unit-shards.mjs');

test('the Windows test parts together are exactly the files npm test runs, each in one part', async () => {
  const { readTests, partition, shardCount } = await shards;
  const suite = readTests(), parts = partition(suite.tests, suite.concurrency);
  const all = fs.readdirSync(__dirname).filter(name => name.endsWith('.test.cjs')).map(name => `tests/${name}`).sort();
  assert.deepEqual(parts.flatMap(part => [...part.latency, ...part.files]).sort(), all);
  assert.ok(Math.max(...parts.map(part => part.seconds)) < 1.1 * Math.min(...parts.map(part => part.seconds)), 'balanced');
  const job = (await workflow()).jobs['windows-tests'];
  assert.deepEqual(job.strategy.matrix.include.map(entry => entry.part), Array.from({ length: shardCount }, (_, index) => index + 1));
  assert.equal(job.name, `Windows tests \${{ matrix.part }} of ${shardCount}`);
  assert.equal(job.strategy['fail-fast'], false);
  assert.deepEqual(job.needs, 'reuse', 'beside the build, not after it');
  const run = name => job.steps.find(step => step.name === name);
  assert.equal(run('Run unit and integration tests').if, "steps.affected.outputs.full == 'true'");
  assert.equal(run('Run selected test files').if, "steps.affected.outputs.full != 'true'");
  assert.equal(run('Run unit and integration tests').run, 'node scripts/unit-shards.mjs --part ${{ matrix.part }}');
  assert.equal(run('Run selected test files').run, 'node scripts/unit-shards.mjs --part ${{ matrix.part }} --plan .test-output/affected-tests.json');
});

test('a new test file always lands in one part, and the latency files run one at a time with nothing beside them', async t => {
  const { readTests, partition, partCommands } = await shards;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-unit-shards-'));
  t.after(async () => { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  fs.mkdirSync(path.join(directory, 'tests'));
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ scripts: require('../package.json').scripts }));
  const names = ['dispatch', 'room-host', 'brand-new', 'pace-a', 'pace-b'].map(name => `tests/${name}.test.cjs`);
  for (const name of names) fs.writeFileSync(path.join(directory, name), name.includes('pace') ? "require('./helpers/" + "latency-budget.cjs');" : '');
  const suite = readTests(directory), parts = partition(suite.tests, suite.concurrency);
  assert.deepEqual(parts.flatMap(part => [...part.latency, ...part.files]).sort(), [...names].sort());
  const quiet = parts.find(part => part.latency.length);
  assert.deepEqual(quiet.latency, ['tests/pace-a.test.cjs', 'tests/pace-b.test.cjs']);
  const { setup, runs } = partCommands(quiet, suite);
  assert.deepEqual(setup, [['scripts/build-ssh-askpass.cjs'], ['scripts/build-mac-titlebar.cjs', '--optional']]);
  assert.deepEqual(runs[0], ['--test', '--test-concurrency=1', ...quiet.latency]);
  assert.ok(parts.flatMap(part => partCommands(part, suite).runs.slice(part.latency.length ? 1 : 0)).every(argv => argv[1] === '--test-concurrency=4'));
});

test('a test file whose name Node would read as a pattern stops the run instead of being left out', async t => {
  const { readTests } = await shards;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-unit-names-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'tests'));
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ scripts: { test: 'node --test --test-concurrency=4 tests/*.test.cjs' } }));
  fs.writeFileSync(path.join(directory, 'tests', 'a.test.cjs'), '');
  assert.deepEqual(readTests(directory).tests.map(test => test.file), ['tests/a.test.cjs']);
  fs.writeFileSync(path.join(directory, 'tests', 'b[1].test.cjs'), '');
  assert.throws(() => readTests(directory), /Rename tests\/b\[1\]\.test\.cjs/);
});

test('a selective run keeps the full split, runs only the selected files, and a part with none still succeeds', async t => {
  const { main, readTests, partition, shardCount, testCommand, parseOptions } = await shards;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-unit-plan-')), plan = path.join(directory, 'plan.json');
  t.after(async () => { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  t.mock.method(console, 'log', () => {});
  const suite = readTests(), whole = partition(suite.tests, suite.concurrency), unit = ['tests/ci-workflow.test.cjs', 'tests/memory-db.test.cjs'];
  fs.writeFileSync(plan, JSON.stringify({ unit }));
  const ran = [];
  for (let part = 1; part <= shardCount; part++) {
    const files = [];
    assert.equal(main(['--part', String(part), '--plan', plan], (_, argv) => { if (argv[0] === '--test') files.push(...argv.slice(2)); return { status: 0 }; }), 0);
    assert.ok(files.every(file => [...whole[part - 1].latency, ...whole[part - 1].files].includes(file)));
    ran.push(...files);
  }
  assert.deepEqual(ran.sort(), unit);
  fs.writeFileSync(plan, JSON.stringify({ unit: ['tests/gone.test.cjs'] }));
  assert.throws(() => main(['--part', '1', '--plan', plan], () => assert.fail('nothing runs')), /unknown tests/);
  const quiet = String(whole.findIndex(part => part.latency.length) + 1), calls = [];
  assert.equal(main(['--part', quiet], (_, argv) => { calls.push(argv[1]); return { status: argv[1] === '--test-concurrency=1' ? 7 : 0 }; }), 7);
  assert.equal(calls.at(-1), '--test-concurrency=4', 'the other files still run after a latency failure');
  assert.equal(main(['--part', quiet], () => ({ status: 3 })), 3, 'a failed setup command stops the part');
  for (const script of ['node --test tests/*.test.cjs', 'node --test --test-concurrency=4 tests/*.test.cjs other', 'vitest --test --test-concurrency=4 x']) {
    assert.throws(() => testCommand(script), /Unsupported npm test/);
  }
  for (const args of [[], ['--part', '0'], ['--part', String(shardCount + 1)], ['--part'], ['--part', '1', '--part', '2'], ['--wat', '1']]) assert.throws(() => parseOptions(args));
});

test('independent checks keep running after an earlier failure, and nothing is packaged for release unless every step passed', async () => {
  const parsed = await workflow();
  for (const [id, job] of Object.entries(parsed.jobs)) {
    const ids = new Set(job.steps.map(step => step.id).filter(Boolean));
    for (const step of job.steps) {
      for (const needed of step.continues ?? []) {
        const stepId = /^steps\.([\w-]+)\.outcome == 'success'$/.exec(needed)?.[1];
        assert.ok(stepId ? ids.has(stepId) : /^needs\.windows\.result == 'success'$/.test(needed), `${id} / ${step.name}: ${needed}`);
      }
      // A release artifact or a publication keeps the default: it runs only when every earlier step passed.
      const releases = /^(Create checksum|Upload verified|Publish|Download the tested|Verify release assets)/.test(step.name) || id === 'release';
      if (releases) assert.equal(step.continues, undefined, `${id} / ${step.name}`);
    }
  }
  const continuing = id => parsed.jobs[id].steps.filter(step => step.continues).map(step => step.name);
  for (const name of ['Run unit and integration tests', 'Run selected test files']) assert.ok(continuing('windows-tests').includes(name), name);
  for (const name of ['Build Windows installer', 'Verify installer and automatic update metadata', 'Upload the desktop test build']) {
    assert.ok(continuing('windows').includes(name), name);
  }
  assert.deepEqual(parsed.jobs['windows-desktop'].continues, ["needs.windows.outputs['test-build'] == 'success'"]);
  assert.equal(parsed.jobs.windows.outputs['test-build'], '${{ steps.testbuild.outcome }}');
  const desktop = parsed.jobs['windows-desktop'].steps.filter(step => /scripts\/retry\.mjs|npm run test:/.test(step.run ?? ''));
  assert.ok(desktop.length > 15 && desktop.every(step => step.continues?.includes("steps.testbuild.outcome == 'success'")));
  for (const id of ['macos', 'linux']) assert.ok(continuing(id).some(name => name.startsWith('Verify the packaged app')), id);
  assert.ok(continuing('remote-linux').includes('Test real SSH and Linux PTY integration'));
});
