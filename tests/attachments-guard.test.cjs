// What main does so that nothing attached to unsent words is lost: while it is read, in a damaged record, and before a pane closes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTypedDrafts, createHeldMessages, laterRestartBlocker, registerAppTerminal } = require('../electron/app/application-ipc.cjs');
const { validHandoff } = require('../electron/features/native-session/validate.cjs');

const own = 'data:image/png;base64,AAAA', t = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);
const nameOf = digit => `${digit}1111111-1111-1111-1111-111111111111`, picture = digit => ({ name: nameOf(digit), data: own });
const notes = { name: 'notes.pdf', size: 3, path: 'C:\\x\\notes.pdf' };
const facts = { name: 'demo.mp4', seconds: 3, width: 10, height: 10, path: null, said: null, quiet: 'none' };
const words = (more = {}) => ({ text: 'words', quote: null, revision: 1, ...more });

function folder(t2) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-attach-'));
  t2.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'typed-drafts.json'), pictures = path.join(directory, 'typed-draft-pictures');
  return { file, open: (more = {}) => createTypedDrafts({ file, has: () => true, report: assert.fail, ...more }),
    files: () => fs.readdirSync(pictures).sort(), aside: () => fs.readdirSync(directory).filter(name => name.endsWith('.corrupt')).length,
    // The record as an outside hand left it.
    damage(change) { const rows = JSON.parse(fs.readFileSync(file, 'utf8')); change(rows[0][1], rows); fs.writeFileSync(file, JSON.stringify(rows)); } };
}
const boxOf = drafts => drafts.all().kept[0][1];

test('an update nobody asked for waits while anything attached is read, in the box, a returned message or the page alone', async t2 => {
  const dir = folder(t2), typedDrafts = dir.open();
  let copy = null;
  const host = { typedDrafts, draftsFile: dir.file, nativeSessions: { draftPanes: () => [] }, report: assert.fail, endingNotes: async () => [], openRoles: async () => 0,
    store: { projects: [{ terminals: [{ id: 't1' }] }], settings: {} },
    window: { webContents: { executeJavaScript: async script => script.includes('agentrix:drafts:') ? [copy] : { open: false, dictating: false, words: [], fields: [] } } } };
  const blocker = () => laterRestartBlocker(host);
  typedDrafts.keep('t1', words({ reading: 1 }));
  assert.equal(await blocker(), 'draft');
  typedDrafts.keep('t1', words({ returned: [{ id: 'a', text: 'sent', quote: null, reading: 2 }] }));
  assert.equal(await blocker(), 'draft');
  typedDrafts.keep('t1', words());
  assert.equal(await blocker(), null);
  copy = JSON.stringify({ box: { id: 'a', text: 'words', images: [] }, unsent: [{ id: 'b', text: '', images: [], reading: 1 }] });
  assert.equal(await blocker(), 'draft', 'a message the page has not told main of');
  copy = null; typedDrafts.keep('t1', words({ reading: 1 }));
  assert.equal(await blocker(), 'draft');
  host.typedDrafts = dir.open();
  assert.equal(await blocker(), null, 'after a start nothing is read, whether or not the page has said anything since');
});

test('what was still read as the app ended is a note of what was not read from the next start on, and the owner’s own quit counts it as not sent', t2 => {
  const dir = folder(t2), drafts = dir.open(), held = createHeldMessages({ file: path.join(path.dirname(dir.file), 'held.json'), threadOf: () => null, has: () => true, report: assert.fail });
  held.readAttaching(drafts.attaching);
  assert.deepEqual([held.leaveUnsent([], true), held.countUnsent([])], [{ count: 0 }, 0]);
  drafts.keep('t1', words({ reading: 1, returned: [{ id: 'a', text: 'sent', quote: null, reading: 2 }, { id: 'b', text: 'refused', quote: null }] }));
  assert.deepEqual([held.leaveUnsent([], true), held.countUnsent([])], [{ count: 2 }, 2]);
  for (let start = 0; start < 2; start++) {
    const next = dir.open(), { reading, notRead, returned } = boxOf(next);
    assert.deepEqual([reading, notRead, returned.map(draft => [draft.reading, draft.notRead]), next.attaching()], [undefined, 1, [[undefined, 2], [undefined, undefined]], 0]);
    assert.doesNotMatch(fs.readFileSync(dir.file, 'utf8'), /"reading"/);
  }
  dir.damage(box => { box.notRead = -1; box.unread = 3; box.stands = 'left'; });
  const { notRead, unread, stands } = boxOf(dir.open({ report() {} }));
  assert.deepEqual([notRead, unread, stands], [undefined, undefined, 'left'], 'what cannot be read of it goes alone');
});

test('a draft handed over while its attachment is read is taken; no other number of them is', () => {
  const room = reading => validHandoff({ handoff: { changeId: 1, draft: { version: 1, text: '', images: [], undelivered: [],
    rooms: [{ key: 'k', text: 'words', seats: [], withLead: true, images: [], reading }] } } });
  assert.deepEqual([1, 3, 0, -1, 1.5, '1'].map(room), [true, true, false, false, false, false]);
});

test('before a pane closes, a video and files without words are named, also those only the page has', async () => {
  async function asked(box, kept = []) {
    let unsent;
    registerAppTerminal({ registerTerminalIpc: options => options.confirmTerminalClose('t1', '关闭'), confirmTerminalClose: (_id, _verb, _all, _deletes, list) => { unsent = list; },
      window: { webContents: { executeJavaScript: async () => [box && JSON.stringify({ box: { id: 'a', text: '', images: [], ...box } })] } }, report: assert.fail, t,
      typedDrafts: { all: () => ({ kept }) }, sessions: new Map(), fs, store: { findTerminal: () => null } }, { handle() {}, listen() {} });
    return unsent();
  }
  const clip = { ...facts, images: [own] };
  assert.deepEqual(await asked({ files: [notes] }), ['附加的文件']);
  assert.deepEqual(await asked({ clip }), ['一段视频']);
  assert.deepEqual(await asked({ clip }, [['t1', { ...words({ text: '' }), clip: { ...facts, pictures: [picture('a')] } }]]), ['一段视频'], 'once, where both have it');
  assert.deepEqual(await asked({ reading: 1 }), ['未发送的消息']);
  assert.deepEqual(await asked({}), []);
});

test('of a damaged draft only the bad part goes, with its number, and no picture file is deleted for it', t2 => {
  const clip = { ...facts, pictures: [picture('c'), picture('d'), picture('e')] };
  const cases = [
    [box => { box.files[0].size = -1; }, { pictures: 2, clip: true, files: 1, missing: 1 }],
    [box => { box.pictures[0].name = '../../evil'; }, { pictures: 1, clip: true, files: 2, missing: 1 }],
    [box => { box.clip.seconds = 'x'; }, { pictures: 2, clip: false, files: 2, missing: 2 }],
    [box => { box.pictures = 'none'; }, { pictures: 0, clip: true, files: 2, missing: 1 }]];
  for (const [change, expected] of cases) {
    const dir = folder(t2);
    dir.open().keep('t1', words({ pictures: [picture('a'), picture('b')], clip: structuredClone(clip), files: [notes, { ...notes, name: 'b.pdf' }] }));
    dir.damage(change);
    const { text, pictures = [], clip: video, files, missing, nobody } = boxOf(dir.open());
    assert.deepEqual([text, { pictures: pictures.length, clip: !!video, files: files.length, missing }, nobody], ['words', expected, true], String(change));
    const lost = 5 - pictures.length - (video ? 3 : 0);
    assert.deepEqual([dir.files().length, dir.files().filter(name => name.endsWith('.corrupt')).length, dir.aside()], [5, lost, 1]);
    // The next start finds a sound record: nothing is set aside again, and what was stays.
    assert.equal(boxOf(dir.open()).missing, missing);
    assert.deepEqual([dir.files().length, dir.aside()], [5, 1]);
  }
});

test('a damaged returned message keeps its words too, and one that cannot be read keeps its files', t2 => {
  const message = (id, digit) => ({ id, text: id, quote: null, pictures: [picture(digit)], targets: [{ seat: 'docs', name: '文档' }] });
  const dir = folder(t2);
  dir.open().keep('t1', words({ returned: [message('a', 'a'), message('b', 'b')] }));
  dir.damage(box => { box.returned[0].files = [{ name: '' }]; delete box.returned[1].text; });
  const { returned } = boxOf(dir.open());
  assert.deepEqual(returned.map(({ text, pictures, targets, missing, nobody }) => [text, pictures.length, targets.length, missing, nobody]), [['a', 1, 1, 1, undefined]]);
  assert.deepEqual(dir.files(), [nameOf('a'), `${nameOf('b')}.corrupt`]);
  const whole = folder(t2);
  whole.open().keep('t1', words({ pictures: [picture('a')] }));
  fs.writeFileSync(whole.file, '[["t1",');
  const next = whole.open({ report() {} });
  next.keep('t1', words({ text: 'new' }));
  assert.deepEqual([whole.files(), whole.aside()], [[`${nameOf('a')}.corrupt`], 1]);
});

test('what was set aside as damaged goes 30 days after that, never while the record cannot be read', t2 => {
  const dir = folder(t2), root = path.dirname(dir.file), heldFile = path.join(root, 'held.json'), quiet = { report() {} }, day = 24 * 3600 * 1000, now = Date.now();
  const start = (days, more) => {
    t2.mock.timers.enable({ apis: ['Date'], now: now + days * day });
    dir.open(more).all();
    createHeldMessages({ file: heldFile, threadOf: () => null, has: () => true, report: assert.fail, ...more }).countUnsent([]);
    t2.mock.timers.reset();
  };
  const left = () => [dir.aside(), dir.files().filter(name => name.endsWith('.corrupt')).length];
  dir.open().keep('t1', words({ pictures: [picture('a')] }));
  // Written long before it was set aside: its age does not count from then.
  fs.utimesSync(path.join(root, 'typed-draft-pictures', nameOf('a')), 1, 1);
  for (const file of [dir.file, heldFile]) fs.writeFileSync(file, '[["t1",');
  start(0, quiet);
  assert.deepEqual(left(), [2, 1]);
  fs.writeFileSync(path.join(root, 'typed-draft-pictures', 'mine.corrupt'), 'not ours');
  start(29);
  assert.deepEqual(left(), [2, 2]);
  start(31, { ...quiet, loaded: () => false });
  assert.deepEqual(left(), [1, 2], 'with the project list unread only the messages kept, which do not hang on it, are cleared');
  fs.mkdirSync(dir.file);
  start(31, quiet);
  assert.deepEqual(left(), [1, 2], 'a record that cannot be read');
  fs.rmdirSync(dir.file);
  fs.writeFileSync(dir.file, '[["t1",');
  fs.mkdirSync(heldFile);
  fs.writeFileSync(`${heldFile}.${nameOf('b')}.corrupt`, '');
  start(31, quiet);
  assert.deepEqual(left(), [3, 2], 'a damaged one, and kept messages that cannot be read');
  fs.rmdirSync(heldFile);
  start(31);
  assert.deepEqual([left(), dir.files()], [[0, 1], ['mine.corrupt']]);
});

test('the app tells the kept messages where to ask what is still read', () => {
  const { registerApplicationIpc } = require('../electron/app/application-ipc.cjs'), attaching = () => 1, asked = [];
  const nothing = () => {}, given = { typedDrafts: { all: nothing, keep: nothing, attaching }, heldMessages: { readAttaching: accessor => asked.push(accessor) },
    createIpcAdapter: () => ({ handle: nothing, listen: nothing }), sessions: new Map(), store: { projects: [], settings: {} } };
  registerApplicationIpc(new Proxy(given, { get: (host, key) => key in host ? host[key] : ['roomHost', 'rooms', 'registerMemoryIpc', 'waitStuckRole', 'process', 'ownerStartsTerminal'].includes(key) ? undefined : nothing }));
  assert.deepEqual(asked, [attaching]);
});
