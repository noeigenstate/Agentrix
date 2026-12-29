const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const load = () => import('../scripts/upgrade-check/points.mjs');

const folder = 'C:\\Users\\made-up\\AppData\\Local\\Programs\\agentrix', exe = `${folder}\\Agentrix.exe`;
const bin = `${folder}\\resources\\integration\\bin`;
const entry = { name: 'Kapelo 2.0.0', version: '2.0.0', command: `"${folder}\\Uninstall Agentrix.exe" /currentuser` };
const root = { pid: 10, parent: 4, path: exe, command: `"${exe}" --updated`, window: true };
const project = { id: 'p1', name: 'made-up-project', path: 'C:\\work\\made-up-project' };
const expected = { folder, version: '2.0.0', project, settings: { fontSize: 17 }, secret: 'made-up' };
const facts = (changes = {}) => ({
  entries: [{ name: 'Other tool', version: '1', command: '"C:\\other\\Uninstall.exe"' }, entry],
  links: ['start menu', 'desktop'].map(place => ({ place, name: 'Kapelo.lnk', target: exe.toUpperCase() })),
  processes: [root, { ...root, pid: 11, parent: 10, command: `"${exe}" --type=renderer`, window: false },
    { ...root, pid: 12, parent: 99, command: `"${exe}" "${bin}\\helper.cjs" mcp`, window: false }],
  executable: true, command: true, userPath: `C:\\tools;${bin}\\`,
  workspace: { projects: [project], settings: { fontSize: 17 } }, opened: { version: '2.0.0', value: 'made-up' },
  feed: 'owner: noeigenstate\nrepo: Agentrix\nprovider: github\n', ...changes,
});

test('the check refuses to run anywhere but a GitHub-hosted Windows runner, before it reads its arguments', async () => {
  const { refusal } = await load();
  const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
  assert.equal(refusal(hosted, 'win32'), null);
  for (const [env, platform] of [[{}, 'win32'], [{ ...hosted, RUNNER_ENVIRONMENT: 'self-hosted' }, 'win32'], [hosted, 'linux']]) assert.ok(refusal(env, platform));
  // This test also runs on GitHub: the variables are taken away, or the real check would start.
  const { status, stderr } = spawnSync(process.execPath, [path.join(__dirname, '../scripts/upgrade-check.mjs')],
    { env: { ...process.env, GITHUB_ACTIONS: '', RUNNER_ENVIRONMENT: '' }, encoding: 'utf8' });
  assert.equal(status, 1);
  assert.match(stderr, /runs only on a GitHub-hosted runner/);
});

test('arguments name one installer and one release tag, and nothing else passes', async () => {
  const { readArguments, releaseFile } = await load();
  const options = readArguments(['--installer', 'release/Agentrix-Setup-2.0.0-beta.1-x64.exe', '--from', 'v1.7.4']);
  assert.equal(options.version, '2.0.0-beta.1');
  assert.equal(releaseFile(options.tag, options.oldInstaller), 'https://github.com/noeigenstate/Agentrix/releases/download/v1.7.4/Agentrix-Setup-1.7.4-x64.exe');
  for (const args of [[], ['--installer', 'other.exe', '--from', 'v1.7.4'], ['--installer', 'Agentrix-Setup-2.0.0-x64.exe', '--from', '../v1.7.4'],
    ['--installer', 'Agentrix-Setup-2.0.0-x64.exe', '--from', 'v1.7.4', '--other']]) assert.throws(() => readArguments(args));
});

test('the listed digest belongs to exactly the named file', async () => {
  const { listedDigest } = await load(), a = 'a'.repeat(64), b = 'B'.repeat(64);
  const sums = `\uFEFF${a}  setup.exe.blockmap\r\n${b}  setup.exe\r\n`;
  assert.equal(listedDigest(sums, 'setup.exe'), b.toLowerCase());
  assert.throws(() => listedDigest(sums, 'other.exe'), /does not list/);
});

test('a computer with an installation, a shortcut or a profile is not fresh', async () => {
  const { alreadyThere } = await load();
  assert.deepEqual(alreadyThere({ entries: facts().entries.slice(0, 1), links: [] }, false), []);
  assert.equal(alreadyThere(facts(), true).length, 4);
});

test('all points hold after a good upgrade, and each broken state fails exactly its own point', async () => {
  const { ROUNDS, judge } = await load();
  const failed = changes => judge(ROUNDS.upgrade, facts(changes), expected).filter(point => !point.passed).map(point => point.name);
  assert.deepEqual(failed(), []);
  const [start, desktop] = facts().links, old = { ...desktop, name: 'Agentrix.lnk' };
  const broken = [
    [/uninstall entry/, { entries: [entry, { ...entry, name: 'Agentrix 1.7.4', version: '1.7.4' }] }],
    [/uninstall entry/, { entries: [{ ...entry, name: 'Agentrix 2.0.0' }] }],
    [/uninstall entry/, { entries: [{ ...entry, version: '1.7.4' }] }],
    [/uninstall entry/, { entries: [{ ...entry, command: '"C:\\elsewhere\\Uninstall Agentrix.exe"' }] }],
    [/runs once/, { executable: false }], [/runs once/, { processes: [] }],
    [/runs once/, { processes: [root, { ...root, pid: 20 }] }], [/runs once/, { processes: [{ ...root, window: false }] }],
    [/Start menu/, { links: [desktop] }], [/Start menu/, { links: [{ ...start, target: 'C:\\old\\Agentrix.exe' }, desktop] }],
    [/Desktop/, { links: [start, desktop, old] }], [/Desktop/, { links: [start, old] }],
    [/project and settings/, { workspace: { projects: [], settings: { fontSize: 17 } } }],
    [/project and settings/, { workspace: { projects: [project], settings: { fontSize: 12 } } }],
    [/encrypted/, { opened: { version: '2.0.0', error: 'cannot decrypt' } }], [/encrypted/, { opened: { version: '1.7.4', value: 'made-up' } }],
    [/PATH once/, { userPath: 'C:\\tools' }], [/PATH once/, { userPath: `${bin};${bin}` }], [/PATH once/, { command: false }],
    [/app-update/, { feed: 'provider: github\nowner: noeigenstate\nrepo: Kapelo\n' }], [/app-update/, { feed: '{' }],
  ];
  for (const [name, changes] of broken) {
    const names = failed(changes);
    assert.equal(names.length, 1, JSON.stringify({ changes, names }));
    assert.match(names[0], name);
  }
});

test('a deleted desktop link must stay away under either name', async () => {
  const { ROUNDS, judge } = await load(), [start, desktop] = facts().links;
  assert.equal(judge(ROUNDS.noDesktop, { links: [start] }, expected)[0].passed, true);
  assert.equal(judge(ROUNDS.noDesktop, { links: [start, desktop] }, expected)[0].passed, false);
});

test('the run is proven only when every point of every round was judged and holds', async () => {
  const { ROUNDS, judge, verdict } = await load();
  const upgrade = judge(ROUNDS.upgrade, facts(), expected), again = judge(ROUNDS.again, facts(), expected);
  const all = [...upgrade, ...again, ...judge(ROUNDS.noDesktop, { links: [] }, expected)];
  assert.equal(verdict(all).proven, true);
  assert.equal(verdict(all, 'an installer failed').proven, false);
  const early = verdict(upgrade, 'Timed out');
  assert.equal(early.proven, false);
  assert.equal(early.points.length, all.length);
  assert.match(early.points.at(-1).evidence, /not reached: Timed out/);
});
