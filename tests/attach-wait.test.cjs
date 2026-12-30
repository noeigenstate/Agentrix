// Files attached while others of the same pane are on their way, also once the message those belong to was sent: one upload at a time, in the order given.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openBox, settle } = require('./helpers/attach-box.cjs');
const drafts = require('../src/features/native-session/draft-handoff.ts');
const { withNotes } = require('../src/shared/message-notes.ts');

const file = name => ({ name, size: 1, path: `C:\\docs\\${name}` });
const said = (text, ...names) => withNotes(text, { clip: null, files: names.map(file) }, 1);
const uploads = view => view.takes.map(({ files }) => files[0].name);
const drop = async (view, ...names) => { for (const name of names) view.drop(view.file('', name)); await settle(); };
const finish = async (view, at, error = null) => { view.takes[at].resolve({ files: error ? [] : [file(view.takes[at].files[0].name)], error }); await settle(); view.all(); };

test('a file dropped for the next message waits for those of the one just sent, and both messages go out in order with their own files', async t => {
  const view = openBox(t, 'w-sent');
  await drop(view, 'a', 'b'); view.type('one'); await view.enter();
  await drop(view, 'c'); view.type('two'); await view.enter();
  assert.deepEqual([uploads(view), view.alerts()], [['a'], []]);
  await finish(view, 0); assert.deepEqual(uploads(view), ['a', 'b']);
  await finish(view, 1); assert.deepEqual([uploads(view), view.sends.map(({ text }) => text)], [['a', 'b', 'c'], [said('one', 'a', 'b')]]);
  await finish(view, 2); assert.deepEqual(view.sends.map(({ text }) => text), [said('one', 'a', 'b'), said('two', 'c')]);
});

test('one that fails or is stopped lets the next go; one stopped while it waits is never uploaded', async t => {
  const view = openBox(t, 'w-stop');
  await drop(view, 'a'); view.type('one'); await view.enter();
  await drop(view, 'b', 'c');
  view.fileChips().onStop(view.fileChips().adding[0]); await settle();
  await finish(view, 0, '没有附加：a。太大。');
  assert.deepEqual([uploads(view), view.sends], [['a', 'c'], []]);
  await finish(view, 1);
  assert.deepEqual([drafts.draftsOf('w-stop').box.files, drafts.draftsOf('w-stop').unsent[0].unread], [[file('c')], '没有附加：a。太大。']);
});

test('the wait goes on while the view is closed, and another pane does not wait for this one', async t => {
  const view = openBox(t, 'w-left');
  await drop(view, 'a'); view.type('one'); await view.enter(); await drop(view, 'b');
  view.reopen(); assert.deepEqual(uploads(view), ['a']);
  await finish(view, 0); await finish(view, 1);
  assert.deepEqual([uploads(view), view.sends.length, drafts.draftsOf('w-left').box.files], [['a', 'b'], 1, [file('b')]]);
  await drop(view, 'c');
  const other = openBox(t, 'w-other'); await drop(other, 'd');
  assert.deepEqual(uploads(other), ['d']);
});
