const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { parseAgentScreen } = require('../src/features/agents/agent-screen.ts');
const { folderTrustKey, insideProject } = require('../src/features/terminal/folder-trust.ts');

const ROOT = 'C:\\work\\demo';
const read = file => fs.readFileSync(path.join(__dirname, 'fixtures', file), 'utf8').split(/\r?\n/);
// The recorded Claude Code 2.1.296 prompt, its folder row naming the project.
const trustRows = (folder = ROOT) => read('screens/claude-investigation-trust.txt').map(row => row.replace(/<project-root>/g, folder));
const onTrust = rows => rows.map(row => row === ' ❯ No, exit' ? '   No, exit' : row === '   Yes, I trust this folder' ? ' ❯ Yes, I trust this folder' : row);
const choiceOf = rows => parseAgentScreen('claude', rows).choice;
const DOWN = '\x1b[B', ENTER = '\r';

test('only the recorded folder question for the owner’s project folder gets a key: Down from No, exit, then Enter on the trusting option', () => {
  assert.equal(folderTrustKey('claude', choiceOf(trustRows()), ROOT), DOWN);
  assert.equal(folderTrustKey('claude', choiceOf(onTrust(trustRows())), ROOT), ENTER);
  assert.equal(folderTrustKey('claude', choiceOf(trustRows('c:/WORK/demo/')), ROOT), DOWN, 'a Windows folder in another case and slash is the same folder');
  assert.equal(folderTrustKey('claude', choiceOf(trustRows('C:\\work\\demo\\packages\\app')), ROOT), DOWN, 'a session working inside the project');
  for (const folder of ['C:\\work', 'C:\\work\\demo-other', 'D:\\work\\demo', 'C:\\Users\\<user>'])
    assert.equal(folderTrustKey('claude', choiceOf(trustRows(folder)), ROOT), null, `${folder} is not the owner’s project folder`);
  assert.equal(folderTrustKey('claude', choiceOf(trustRows()), null), null, 'no project folder, no answer');
  assert.equal(folderTrustKey('claude', choiceOf(trustRows()), '/'), null, 'a root that names nothing trusts nothing');
  assert.ok(insideProject('/srv/app/src', '/srv/app') && !insideProject('/srv/App', '/srv/app'), 'POSIX paths keep their letter case');
});

test('a folder is the project’s only as its own system reads it: letter case, drive, UNC and slashes; never a . or .. part or a look-alike', () => {
  const windows = [
    ['c:\\work\\demo', true], ['C:\\WORK\\Demo\\App', true], ['C:/work\\demo/app', true], ['C:\\work\\demo\\\\', true],
    ['C:\\work\\demo2', false], ['C:\\work\\demo-other\\app', false], ['C:\\work\\dem', false], ['D:\\work\\demo', false],
    ['C:\\work\\demo\\..\\other', false], ['C:\\work\\demo\\.\\app', false], ['C:\\work\\demo\\..', false], ['C:\\work\\other\\..\\demo', false],
  ];
  for (const [folder, inside] of windows) assert.equal(insideProject(folder, ROOT), inside, folder);
  const share = '\\\\server\\share\\demo';
  for (const [folder, inside] of [['\\\\SERVER\\Share\\demo\\app', true], ['//server/share/demo', true], ['\\\\server\\share\\demo2', false],
    ['\\\\other\\share\\demo', false], ['\\\\server\\share\\demo\\..\\x', false], ['C:\\server\\share\\demo', false]]) assert.equal(insideProject(folder, share), inside, folder);
  for (const [folder, inside] of [['/srv/app', true], ['/srv/app/src', true], ['/srv/App', false], ['/srv/app2', false], ['/srv/app/../etc', false], ['/srv/./app', false]])
    assert.equal(insideProject(folder, '/srv/app'), inside, folder);
  assert.equal(folderTrustKey('claude', choiceOf(trustRows('C:\\work\\demo\\..\\..\\Windows')), ROOT), null, 'the prompt itself gets no key either');
});

test('a folder path the terminal folded onto a second row is never answered by its first row', () => {
  const folded = (first, rest) => trustRows().flatMap(row => row === ` ${ROOT}` ? [` ${first}`, rest] : [row]);
  assert.ok(trustRows().includes(` ${ROOT}`) && trustRows()[trustRows().indexOf(` ${ROOT}`) + 1] === '', 'the recorded prompt has a blank row after its folder');
  for (const [first, rest] of [[ROOT, '-evil'], [ROOT + '\\', 'evil'], [ROOT, '\\..\\..\\Windows']]) {
    const choice = choiceOf(folded(first, rest));
    assert.equal(folderTrustKey('claude', choice, ROOT), null, `${first} / ${rest}`);
    assert.equal(folderTrustKey('claude', choiceOf(onTrust(folded(first, rest))), ROOT), null);
  }
});

test('every other choice stays the owner’s: permissions, plans, questions, menus and a changed prompt get no key', () => {
  const screens = path.join(__dirname, 'fixtures/screens');
  for (const file of fs.readdirSync(screens).filter(name => /^claude-investigation-(?!trust)/.test(name))) {
    const choice = choiceOf(read('screens/' + file).map(row => row.replace(/<project-root>/g, ROOT)));
    assert.equal(folderTrustKey('claude', choice, ROOT), null, file);
  }
  const changed = [trustRows().map(row => row.replace('Yes, I trust this folder', 'Yes, and trust every folder')),
    trustRows().map(row => row.replace('Accessing workspace:', 'Accessing files:')),
    trustRows().map(row => row.replace('Enter to confirm · Esc to cancel', 'Enter to select · Esc to cancel'))];
  for (const rows of changed) assert.equal(folderTrustKey('claude', choiceOf(rows), ROOT), null);
  const codexTrust = parseAgentScreen('codex', read('screens/codex-trust-folder.txt')).choice;
  assert.ok(codexTrust, 'Codex has a trust prompt of its own');
  assert.equal(folderTrustKey('codex', codexTrust, 'C:\\synthetic\\project'), null, 'Codex runs only on app-server in Agentrix, where no screen asks');
});

function driver(t, terminal, root = ROOT) {
  const keys = [], listeners = [];
  const before = global.window;
  global.window = { agentrix: { answerTerminal: (id, key) => keys.push([id, key]) } };
  const harness = hookHarness('src/features/terminal/folder-trust.ts', {
    './terminal-screen.ts': { subscribeParsed: (_id, listener) => { listeners.push(listener); return () => listeners.splice(listeners.indexOf(listener), 1); } },
  });
  t.after(() => { harness.dispose(); global.window = before; });
  const render = props => harness.render('FolderTrust', { root, terminal, ...props });
  render();
  const frame = (rows, extra = {}) => listeners.forEach(listener => listener({ rows, sessionId: terminal.sessionId, pending: false, ...extra }));
  return { keys, frame, render, listeners };
}

test('the terminal answers the folder question once per CLI run: one Down, then one Enter, only on settled frames of its own session', t => {
  const terminal = { id: 'trust-terminal', sessionId: 'pty-1', cliActive: true, agent: 'claude' };
  const h = driver(t, terminal);
  h.frame(trustRows(), { pending: true });
  h.frame(trustRows(), { sessionId: 'another-pty' });
  assert.deepEqual(h.keys, [], 'a frame still parsing, or another session’s, gets nothing');
  h.frame(trustRows()); h.frame(trustRows());
  assert.deepEqual(h.keys, [['trust-terminal', DOWN]], 'Down once, however often the frame repeats');
  h.frame(onTrust(trustRows())); h.frame(onTrust(trustRows()));
  assert.deepEqual(h.keys, [['trust-terminal', DOWN], ['trust-terminal', ENTER]], 'Enter once on the trusting option');
  h.frame(trustRows()); h.frame(onTrust(trustRows()));
  assert.equal(h.keys.length, 2, 'the run has answered: a prompt drawn again is the owner’s');
});

test('the terminal sends nothing for another folder, another choice, a CLI without the question or no running CLI', t => {
  const claude = { id: 'other', sessionId: 'pty-2', cliActive: true, agent: 'claude' };
  const other = driver(t, claude, 'C:\\elsewhere');
  other.frame(trustRows()); other.frame(onTrust(trustRows()));
  other.frame(read('screens/claude-investigation-bash.txt'));
  assert.deepEqual(other.keys, []);
  const idle = driver(t, { ...claude, id: 'idle', cliActive: false });
  assert.equal(idle.listeners.length, 0, 'no CLI running: nothing is watched');
  const codex = driver(t, { ...claude, id: 'codex', agent: 'codex' });
  assert.equal(codex.listeners.length, 0, 'a CLI whose screen has no folder question is not watched');
});

test('Claude Code the owner runs in a terminal of their own gets no key, even for the project folder', t => {
  const own = driver(t, { id: 'own', sessionId: 'pty-3', cliActive: true, agent: 'claude', ownerShell: true });
  assert.equal(own.listeners.length, 0, 'the owner’s terminal is not watched');
  own.frame(trustRows()); own.frame(onTrust(trustRows()));
  assert.deepEqual(own.keys, []);
});

test('the reading view and the decision page show no card for the folder question the terminal answers', t => {
  const { popupHarness, elements } = require('./reading-popup-coverage.test.cjs');
  const { DIALOG_SETTLE } = require('../src/features/reading/reading-ready.ts');
  const reading = popupHarness(t, 'claude', []);
  reading.props.projectPath = ROOT; reading.view.rows = trustRows(); reading.render(); reading.tick(DIALOG_SETTLE * 2);
  assert.equal(reading.popup(), undefined, 'no popup over the conversation');
  assert.equal(reading.waiting(), undefined, 'no waiting card');
  assert.equal(elements(reading.tree()).some(element => element.type?.name === 'CliNotice'), false, 'and no notice: nothing for the owner to do');
  assert.deepEqual(reading.writes, [], 'the reading view itself types nothing');
  reading.props.projectPath = 'C:\\elsewhere'; reading.render(); reading.tick(DIALOG_SETTLE * 2);
  assert.ok(reading.popup() || reading.waiting(), 'any other folder’s question is the owner’s, shown as before');

  const screens = new Map();
  const decisions = hookHarness('src/features/home/decisions.ts', {
    './terminal-screen': { bindApproval: choice => choice, subscribeScreen: (id, listener) => { listener({ rows: screens.get(id), sessionId: 'pty' }); return () => {}; } },
    './review-history': { reviewHistory: () => ({}) }, './agent-screen': require('../src/features/agents/agent-screen.ts'),
    './cli-panel': require('../src/features/reading/cli-panel.ts'),
  });
  t.after(() => decisions.dispose());
  const project = root => ({ id: 'p-' + root, name: 'Project', path: root, unread: 0,
    terminals: [{ id: 't-' + root, sessionId: 'pty', cliActive: true, agent: 'claude', title: '终端 1', needsInput: null }] });
  screens.set('t-' + ROOT, trustRows()); screens.set('t-C:\\elsewhere', trustRows());
  const found = decisions.render('useDecisions', [project(ROOT), project('C:\\elsewhere')]).result.decisions;
  assert.deepEqual(found.map(decision => [decision.projectId, decision.kind]), [['p-C:\\elsewhere', 'choice']], 'only the other folder’s question waits on the owner');
  const own = project(ROOT);
  own.terminals[0].ownerShell = true;
  const owner = decisions.render('useDecisions', [own]).result.decisions;
  assert.deepEqual(owner.map(decision => decision.kind), ['choice'], 'in the owner’s own terminal no key is sent, so the question is the owner’s to see');
});
