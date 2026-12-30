// What main says of the pictures of unsent messages: lost with the page, or gone already.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTypedDrafts } = require('../electron/app/typed-drafts.cjs');

const name = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, big = 'data:image/png;base64,' + 'A'.repeat(9_999_000);
const box = (numbers, more) => ({ text: 'words', quote: null, revision: 1, pictures: numbers.map(n => ({ name: name(n), data: big })), ...more });
function start(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-typed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = { ids: ['t1', 't2'] };
  return { open, record: () => createTypedDrafts({ file: path.join(dir, 'typed-drafts.json'), has: id => open.ids.includes(id), report: assert.fail }) };
}

test('only a picture the page still has is unheld; one a draft says it lacks, and any after a restart, is gone already', t => {
  const { record } = start(t), main = record();
  main.keep('t1', box([1, 2, 3])); main.keep('t2', box([], { missing: 1 }));
  assert.equal(main.unheld(), false);
  main.keep('t2', box([4]));
  assert.equal(main.unheld(), true);
  assert.deepEqual([record().unheld(), record().all().kept[1][1].missing], [false, 1]);
  // The page names a picture it gave before without its data.
  main.keep('t2', { ...box([]), pictures: [{ name: name(4) }] });
  assert.equal(main.unheld(), true);
  main.keep('t2', box([], { missing: 1 }));
  assert.equal(main.unheld(), false);
});

test('a video counts whole, a message main gives back hides nothing, and a terminal that is gone holds nothing', t => {
  const { record, open } = start(t), main = record();
  const clip = { name: 'a.mp4', seconds: 1, width: 1, height: 1, path: null, said: 'spoken', quiet: '', pictures: [{ name: name(4), data: 'data:image/png;base64,AAAA' }, { name: name(5), data: big }] };
  main.keep('t1', box([1, 2, 3])); main.keep('t2', box([], { clip }));
  assert.equal(main.unheld(), true);
  assert.equal(main.giveBack({ terminalId: 't2', message: { clientMessageId: 'm1', text: 'back' } }), true);
  assert.equal(main.unheld(), true);
  open.ids = ['t1']; main.keep('t2', null);
  assert.equal(main.unheld(), false);
});
