const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const load = () => import('../scripts/upgrade-check/points.mjs');
const loadAllUsers = () => import('../scripts/upgrade-check/all-users.mjs');
const loadDiagnose = () => import('../scripts/upgrade-check/diagnose.mjs');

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

const programFiles = 'C:\\Program Files', shared = `${programFiles}\\agentrix`, key = 'HKLM:\\Software';
const sharedEntry = { name: 'Kapelo 1.9.0', version: '1.9.0', command: `"${shared}\\Uninstall Agentrix.exe" /allusers`, shared: true };
const before = { [`${key}\\made-up\\InstallLocation`]: shared, [`${key}\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\made-up\\UninstallString`]: sharedEntry.command,
  [`${shared}\\Agentrix.exe`]: '10 bytes, 1', 'C:\\Users\\Public\\Desktop\\Kapelo.lnk': '5 bytes, 1' };
const plain = { admin: false, integrity: 8192 };
const movedExpected = { ...expected, programs: 'C:\\Users\\made-up\\AppData\\Local\\Programs', before };
const movedFacts = (changes = {}) => facts({ entries: [sharedEntry, { ...entry, shared: false }], machine: { ...before }, installerRights: plain, terminal: `${bin}\\agentrix.cmd`,
  links: [...facts().links, ...facts().links.map(link => ({ ...link, shared: true, target: `${shared}\\Agentrix.exe` }))], ...changes });

test('only an installation in Program Files with its entry in HKLM counts as one for all users', async () => {
  const { readArguments, sharedFolder, userFolder } = await load(), own = { ...entry, shared: false };
  assert.equal(sharedFolder([sharedEntry], programFiles), shared);
  for (const entries of [[], [own], [sharedEntry, own], [{ ...sharedEntry, shared: false }], [{ ...entry, shared: true }]]) assert.equal(sharedFolder(entries, programFiles), null);
  assert.equal(userFolder([sharedEntry, own]), folder);
  assert.equal(userFolder([sharedEntry]), null);
  const args = ['--installer', 'Agentrix-Setup-2.0.0-x64.exe', '--from', 'v1.9.0'];
  assert.equal(readArguments(args).allUsers, false);
  assert.equal(readArguments([...args, '--all-users']).allUsers, true);
});

test('the update proves nothing unless the installer has no administrator rights and is refused them', async () => {
  const { ALL_USERS_ROUNDS, judge } = await load();
  const passed = facts => judge(ALL_USERS_ROUNDS.restricted, facts).map(point => point.passed);
  assert.deepEqual(passed({ rights: plain, refused: 1058 }), [true, true]);
  assert.deepEqual(passed({ rights: { ...plain, admin: true }, refused: 0 }), [false, false]);
  assert.deepEqual(passed({ rights: { ...plain, integrity: 12288 }, refused: undefined }), [false, false]);
});

test('all points hold after a good move to the user, and each broken state fails exactly its own point', async () => {
  const { ALL_USERS_ROUNDS, judge, verdict } = await load(), links = movedFacts().links, [start, desktop] = links;
  const judged = changes => judge(ALL_USERS_ROUNDS.moved, movedFacts(changes), movedExpected);
  assert.deepEqual(judged().filter(point => !point.passed), []);
  const without = name => Object.fromEntries(Object.entries(before).filter(([item]) => !item.includes(name)));
  const broken = [
    [/all-users copy/, { machine: { ...before, [`${shared}\\Agentrix.exe`]: '11 bytes, 2' } }], [/all-users copy/, { machine: without('InstallLocation') }],
    [/all-users copy/, { machine: { ...before, [`${shared}\\new.dll`]: '1 bytes, 1' } }], [/all-users copy/, { machine: without('Desktop') }],
    [/One entry/, { entries: [sharedEntry] }], [/One entry/, { executable: false }],
    [/One entry/, { entries: [{ ...sharedEntry, version: '2.0.0' }, { ...entry, version: '1.9.0' }] }],
    [/One window/, { processes: [root, { ...root, pid: 20, path: `${shared}\\Agentrix.exe` }] }], [/One window/, { processes: [] }],
    [/installer itself/, { installerRights: { admin: true, integrity: 12288 } }], [/installer itself/, { installerRights: undefined }],
    [/Start menu/, { links: links.filter(link => link !== start) }], [/desktop link/, { links: links.map(link => link === desktop ? { ...link, target: `${shared}\\Agentrix.exe` } : link) }],
    [/new terminal/, { terminal: `${shared}\\resources\\integration\\bin\\agentrix.cmd` }], [/new terminal/, { terminal: '' }],
    [/project and settings/, { workspace: { projects: [], settings: { fontSize: 17 } } }], [/encrypted/, { opened: { version: '2.0.0', error: 'cannot decrypt' } }],
  ];
  for (const [name, changes] of broken) {
    const names = judged(changes).filter(point => !point.passed).map(point => point.name);
    assert.equal(names.length, 1, JSON.stringify({ changes, names }));
    assert.match(names[0], name);
  }
  // A look that found nothing before the update cannot show that nothing changed.
  assert.match(judge(ALL_USERS_ROUNDS.moved, movedFacts({ machine: {} }), { ...movedExpected, before: {} }).find(point => !point.passed).name, /all-users copy/);
  const early = verdict(judged(), null, ALL_USERS_ROUNDS);
  assert.equal(early.proven, false);
  assert.match(early.points[0].evidence, /not reached/);
});

test('the all-users job is one more upgrade job, and both lists of required jobs name it', async () => {
  const { parseWorkflow } = await import('../scripts/ci-preflight-core.mjs');
  const { jobs } = parseWorkflow(fs.readFileSync(path.join(__dirname, '../.github/workflows/build-windows.yml'), 'utf8')), check = jobs['upgrade-check'];
  assert.deepEqual(check.strategy.matrix.include.at(-1), { from: 'v1.7.5-beta.5', mode: '--all-users' });
  assert.match(check.steps.at(-2).run, /--from \$\{\{ matrix\.from \}\} \$\{\{ matrix\.mode \}\}$/m);
  const lists = jobs.reuse.steps.find(step => step.id === 'select').env.REQUIRED_JOBS.match(/\[[^\]]+\]/g).map(list => JSON.parse(list));
  assert.equal(lists.length, 2);
  for (const list of lists) for (const { from } of check.strategy.matrix.include) assert.ok(list.includes(`Windows upgrade from ${from}`), from);
});

test('a failed wait names each process with its parent, session and rights, and each window with its class', async () => {
  const { processLine, windowLine } = await loadDiagnose();
  const item = { pid: 10, name: 'Agentrix.exe', parent: 4, parentName: 'explorer.exe', session: 1, path: exe, command: `"${exe}" --updated`, rights: '{"admin":false}' };
  assert.equal(processLine(item), `process 10 Agentrix.exe | parent 4 explorer.exe | session 1 | rights {"admin":false} | "${exe}" --updated`);
  assert.match(processLine({ ...item, parentName: '', path: '', command: '' }), /parent 4 \(ended\).*path not readable$/);
  assert.equal(windowLine({ pid: 10, title: 'Kapelo', kind: 'Chrome_WidgetWin_1' }), 'window of 10 | Chrome_WidgetWin_1 | "Kapelo"');
});

// The service that grants administrator rights and `elevate` are left alone here: on a user's computer that stops a service or opens a dialog. `screenshot` would picture the user's screen.
test('the helper runs a program without administrator rights, and the look at the computer sees a changed file', { skip: process.platform !== 'win32' }, async t => {
  const { buildHelper, commandLine, readMachine, rightsOf, runRestricted, windowsOf } = await loadAllUsers();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade check 检查-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const helper = await buildHelper(directory), script = path.join(directory, 'child.cjs');
  // The program looks at itself from a child of its own; what the helper read of it before it began must be the same.
  fs.writeFileSync(script, `const [, , helper, code] = process.argv;
    process.stdout.write(require('node:child_process').execFileSync(helper, ['rights', String(process.pid)]));
    process.exitCode = Number(code);`);
  const { rights, output } = await runRestricted(helper, [process.execPath, script, helper, '0']);
  // As a user's own programs, it lets its logon session open what it creates: without that Chromium's sandboxed processes fail.
  assert.deepEqual(rights, { ...plain, logon: true });
  assert.deepEqual(JSON.parse(output), rights);
  await assert.rejects(runRestricted(helper, [process.execPath, script, helper, '7']), { code: 7 });
  // An NSIS installer takes only an unquoted /S for a silent one.
  assert.equal(commandLine(['C:\\made up\\setup.exe', '--updated', '/S']), '"C:\\made up\\setup.exe" --updated /S');
  await assert.rejects(rightsOf(helper, 0));
  for (const item of await windowsOf(helper)) assert.deepEqual(Object.values(item).map(value => typeof value), ['number', 'string', 'string']);
  for (const { pid, parent, session } of await (await loadDiagnose()).readRelated()) assert.ok([pid, parent, session].every(Number.isInteger));

  const copy = path.join(directory, 'copy'), nested = path.join(copy, 'resources', 'app.asar'), link = path.join(directory, 'Kapelo.lnk');
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  for (const file of [nested, link]) fs.writeFileSync(file, 'old');
  const look = () => readMachine(copy, [{ file: link, shared: true }, { file: 'not looked at', shared: false }], 'made-up-guid');
  const first = await look();
  assert.deepEqual(Object.keys(first).sort(), [link, nested].sort());
  fs.writeFileSync(nested, 'newer');
  const second = await look();
  assert.notEqual(second[nested], first[nested]);
  assert.equal(second[link], first[link]);
});
