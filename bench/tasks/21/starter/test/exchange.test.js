import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBook, loadBook, runCli } from '../src/index.js';

const OPTIONS = { home: 'EUR', digits: 2, firstMonth: '2026-01' };
const PERSON = { id: 'ann', name: 'Ann', start: '2025-06-01' };
const PLAN = { id: 'flat', from: '2026-01', tiers: [{ upTo: null, bps: 1000 }], clawbackDays: null };
const HEADER = 'type,id,date,client,currency,amount,plan,shares';

function openOffice() {
  const book = createBook(OPTIONS);
  book.addPerson(PERSON);
  book.setPlan(PLAN);
  return book;
}

test('a batch is all or nothing', () => {
  const book = openOffice(), before = book.exportBook();
  const steps = [{ op: 'addItem', input: { personId: 'ann', date: '2026-01-02', amount: 5 } }, { op: 'close', input: { month: '2026-02' } }];
  assert.throws(() => book.batch({ steps }), (error) => error.code === 'ORDER' && error.index === 1);
  assert.equal(book.exportBook(), before);
});

test('a book comes back from its text', () => {
  const text = openOffice().exportBook();
  assert.equal(loadBook(text).exportBook(), text);
  assert.throws(() => loadBook('{}'), (error) => error.code === 'IMPORT' && error.index === null);
});

test('sales come in as a table', () => {
  const book = openOffice();
  const text = `${HEADER}\nsale,s1,2026-01-10,,,1000.00,flat,ann:1\nrefund,s1,2026-01-11,,,250.5,,\n`;
  assert.deepEqual(book.importSales({ text }), { sales: 1, refunds: 1 });
  assert.equal(book.sale({ id: 's1', asOf: '2026-01' }).net, 74950);
});

test('every bad row of a table is named', () => {
  const book = openOffice();
  const text = `${HEADER}\nsale,s1,2026-01-10,,,1.005,flat,ann:1\nsale,s2,2026-01-10,,,1,none,ann:1\n`;
  assert.throws(() => book.importSales({ text }), (error) => {
    assert.deepEqual(error.problems, [{ line: 2, code: 'INVALID' }, { line: 3, code: 'NOT_FOUND' }]);
    return error.code === 'IMPORT';
  });
});

test('payouts go out as a table', () => {
  const book = openOffice();
  book.addItem({ personId: 'ann', date: '2026-01-02', amount: 1205 });
  book.close({ month: '2026-01' });
  assert.equal(book.exportCsv({ kind: 'payouts' }),
    'id,month,version,person,amount,currency,payAmount,status,paidOn\r\nT1,2026-01,1,ann,12.05,EUR,12.05,due,\r\n');
});

test('the command line keeps a book in a file', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splitbook-test-')), file = path.join(dir, 'book.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const run = async (...args) => {
    let out = '', err = '';
    const code = await runCli([file, ...args], { stdout: { write: (text) => { out += text; } }, stderr: { write: (text) => { err += text; } } });
    return [code, out, err.split(':')[0]];
  };
  assert.deepEqual(await run('new', JSON.stringify(OPTIONS)), [0, '{}\n', '']);
  assert.deepEqual(await run('call', 'addPerson', JSON.stringify(PERSON)), [0, '{}\n', '']);
  assert.equal(JSON.parse((await run('call', 'person', '{"personId":"ann"}'))[1]).name, 'Ann');
  assert.deepEqual(await run('call', 'close', '{"month":"2026-05"}'), [1, '', 'ORDER']);
  assert.deepEqual(await run('call', 'nothing'), [2, '', 'USAGE']);
});
