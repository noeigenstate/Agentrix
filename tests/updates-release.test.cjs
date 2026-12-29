const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { BETA_AGREEMENT_VERSION } = require('../electron/updates.cjs');
const { shellExecutable } = require('../electron/features/claude-sdk/shell.cjs');
const bash = () => process.env.AGENTRIX_TEST_BASH || (process.platform === 'win32' ? shellExecutable(process.env) : 'bash');

test('main and renderer require the same beta agreement version', () => {
  const renderer = rendererLoader({ './i18n': { t: text => text } })('src/features/settings/beta-agreement.ts');
  assert.equal(renderer.BETA_AGREEMENT_VERSION, BETA_AGREEMENT_VERSION);
});

test('beta release versions are accepted by release notes and the workflow version guards', async () => {
  const { releaseNotes } = await import('../scripts/release-notes.mjs');
  const version = '1.3.27-beta.1';
  const notes = releaseNotes([{ title: 'Title', text: 'Text' }], { Title: 'Title', Text: 'Text' }, version);
  assert.match(notes, /^\*\*Windows test build:\*\*/);
  assert.match(notes, /^## Changes in 1\.3\.27-beta\.1$/m);
  const workflow = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/workflows/build-windows.yml'), 'utf8'));
  const windows = workflow.jobs.windows.steps.find(step => step.name === 'Validate release version').run;
  const pattern = windows.match(/\$version -notmatch '([^']+)'/)[1];
  assert(new RegExp(pattern).test(version));
  assert(windows.includes('$env:GITHUB_REF_NAME -ne "v$version"'));
  assert.deepEqual(workflow.on.push.branches, ['main']);
  assert(workflow.on.push.tags.includes('v*'));
  for (const job of ['macos', 'linux']) {
    const validation = workflow.jobs[job].steps.find(step => step.id === 'version').run;
    assert(new RegExp(validation.match(/\$version =~ (\S+) /)[1]).test(version));
    assert(validation.includes('$GITHUB_REF_NAME != "v$version"'));
  }
});

test('the prerelease workflow requires and uploads the feed, installer and blockmap', () => {
  const workflow = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/workflows/build-windows.yml'), 'utf8'));
  const assets = workflow.jobs.windows.steps.find(step => step.name === 'Upload verified executable').with.path;
  for (const file of ['release/Agentrix-Setup-*.exe', 'release/Agentrix-Setup-*.exe.blockmap', 'release/latest.yml']) assert(assets.includes(file));
  const verify = workflow.jobs.release.steps.find(step => step.name === 'Verify release assets and prepare notes').run;
  for (const file of ['"$RELEASE_INSTALLER"', '"$RELEASE_INSTALLER.blockmap"', 'latest.yml']) assert(verify.includes(`test -f ${file}`));
  const publish = workflow.jobs.release.steps.find(step => step.name === 'Publish verified release assets').run;
  assert(publish.includes('if [[ "$RELEASE_VERSION" == *-* ]]; then flags=(--prerelease --latest=false); fi'));
  assert(publish.includes('($installer + ".blockmap")'), 'published-release reruns also verify the blockmap');
});

function releaseBody(version, changes = `## Changes in ${version}`) {
  const workflow = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/workflows/build-windows.yml'), 'utf8'));
  const verify = workflow.jobs.release.steps.find(step => step.name === 'Verify release assets and prepare notes').run;
  const bodies = [...verify.matchAll(/cat > release-notes\.md <<EOF\n[\s\S]*?\nEOF/g)];
  assert.equal(bodies.length, 2, 'the workflow includes beta and stable release body heredocs');
  const condition = verify.match(/^if \[\[ "\$RELEASE_VERSION" == \*-beta\.\* \]\]; then$/m)?.[0];
  assert(condition, 'the workflow selects the Windows beta body by release version');
  const stableSetup = verify.indexOf("release_notice=''");
  assert(stableSetup >= 0 && stableSetup < bodies[1].index, 'the stable setup precedes its body');
  // Execute the real branch condition, body setup and heredocs without artifact or release commands.
  const source = [condition, bodies[0][0], 'else',
    verify.slice(stableSetup, bodies[1].index + bodies[1][0].length), 'fi'].join('\n');
  const heredoc = 'cat > release-notes.md <<EOF';
  assert.equal(source.split(heredoc).length, 3, 'both body redirects are replaced before executing the shell');
  const script = source.replaceAll(heredoc, 'cat <<EOF');
  const result = spawnSync(bash(), ['-c', script], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, RELEASE_VERSION: version, RELEASE_INSTALLER: `Agentrix-Setup-${version}-x64.exe`, MAC_IMAGE: `Agentrix-${version}-mac-arm64.dmg`,
      changes, GITHUB_SHA: 'a'.repeat(40), GH_REPO: 'owner/repository', BUILD_RUN_ID: '123' },
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  return result.stdout;
}

function macVersionFromCommand(body) {
  const command = body.split('\n').find(line => line.startsWith('curl -fsSL '));
  assert(command, 'release notes include the macOS installer command');
  // The downloaded script is local fixture text: running the command must pass the version to bash, not curl.
  const script = ['curl() {', "cat <<'INSTALLER'", 'printf \'%s\' "${AGENTRIX_VERSION:-latest}"', 'INSTALLER', '}', command].join('\n');
  const env = { ...process.env };
  delete env.AGENTRIX_VERSION;
  const result = spawnSync(bash(), ['-c', script], { encoding: 'utf8', windowsHide: true, env });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  return { command, version: result.stdout };
}

test('beta release bodies identify a Windows test build and include only Windows installation instructions', async () => {
  const { releaseNotes } = await import('../scripts/release-notes.mjs');
  const version = '1.3.27-beta.1';
  const changes = releaseNotes([{ title: 'Title', text: 'Text' }], { Title: 'Title', Text: 'Text' }, version);
  const body = releaseBody(version, changes);
  assert.match(body, /^\*\*Windows test build:\*\*.*Windows only.*unstable.*Beta.*agreement/);
  assert.match(body, /^## Changes in 1\.3\.27-beta\.1$/m);
  assert.match(body, /\*\*Windows:\*\* install \*\*Agentrix-Setup-1\.3\.27-beta\.1-x64\.exe\*\*/);
  assert.match(body, /SHA-256 checksums are attached in \*\*SHA256SUMS\.txt\*\*/);
  assert.doesNotMatch(body, /macOS|Linux|install-macos|AGENTRIX_VERSION=|curl -fsSL|chmod \+x|xattr/);
});

test('stable release bodies keep their original introduction and unpinned macOS command', () => {
  const body = releaseBody('1.3.27');
  assert(body.startsWith('The Windows x64 installer of Kapelo, a macOS edition for Apple silicon, and Linux editions for x64 and arm64.\n'));
  assert.match(body, /drag the app to Applications/);
  assert.doesNotMatch(body, /Test build:|prerelease|AGENTRIX_VERSION=/);
  const install = macVersionFromCommand(body);
  assert.equal(install.command, 'curl -fsSL https://raw.githubusercontent.com/noeigenstate/Agentrix/main/scripts/install-macos.sh | bash');
  assert.equal(install.version, 'latest');
  // Entire rendered body from c0ae0f5, before Windows-only betas, with this fixture's exact inputs; only the Linux paragraph
  // has since changed, for the AppImage names without "linux" and their AppImageUpdate support from 1.4.1 on, and the app's name.
  assert.equal(createHash('sha256').update(body.replaceAll('Kapelo', 'Agentrix')).digest('hex'), 'a84adc8f3e7201ad1d978cb384d78615204ec269095e2f936129af41a1417c48');
});
