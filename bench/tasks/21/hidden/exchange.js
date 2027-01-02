// Batches, previews, saved books, tables and the command line (chapters 9 and 10, with what they carry).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APR, audit, close, ending, FEB, JAN, lines, MAR, office, parts, plain, point, refusal, refused, replay, same, sell, stories } from './kit.js';
import { Model } from './model.js';
import { isWrite, random } from './story.js';

const HEADER = 'type,id,date,client,currency,amount,plan,shares';
const bare = ({ op, input }) => ({ op, input });
const money = (amount, digits) => {
  const text = String(Math.abs(amount)).padStart(digits + 1, '0'), at = text.length - digits;
  return `${amount < 0 ? '-' : ''}${text.slice(0, at)}${digits ? `.${text.slice(at)}` : ''}`;
};
const logOf = (text) => JSON.parse(text).log;
// The same value with the keys of every object the other way round.
const turned = (value) => {
  if (Array.isArray(value)) return value.map(turned);
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([key, inner]) => [key, turned(inner)])) : value;
};

point('[1.3, 1.5, 9.1] a batch sees its own steps, and gives back every number when one of them fails', (api) => {
  const book = office(api), item = (amount, personId = 'ann') => ({ op: 'addItem', input: { personId, date: '2026-01-10', amount } });
  const steps = [item(500), { op: 'removeItem', input: { id: 'I1', date: '2026-01-11' } }, item(800), { op: 'close', input: { month: JAN } },
    { op: 'markPaid', input: { id: 'T1', date: '2026-02-01' } }, { op: 'reopen', input: { month: JAN, reason: 'again' } }];
  const failed = (list, code, index) => {
    const before = [book.exportBook(), book.ledger(), book.payouts(), book.overview()], error = refusal(() => book.batch({ steps: list }));
    assert.deepEqual([error.code, error.index], [code, index]);
    same([book.exportBook(), book.ledger(), book.payouts(), book.overview()], before);
  };
  failed([...steps, item(1, 'nobody')], 'NOT_FOUND', 6);
  failed([...steps, { op: 'markPaid', input: { id: 'T1', date: '2026-02-01' } }], 'STATE', 6);
  failed([item(1), { op: 'close', input: { month: JAN, more: 1 } }, item(1, 'nobody')], 'INVALID', 1);
  failed([item(1), { op: 'close' }], 'INVALID', 1);
  for (const op of ['batch', 'preview', 'importSales', 'payouts', 'constructor', undefined]) failed([item(1, 'nobody'), { op, input: {} }], 'INVALID', undefined);
  for (const list of [[], Array(201).fill(item(1)), [{ ...item(1), note: 1 }], [null], undefined]) failed(list, 'INVALID', undefined);
  const { results } = book.batch({ steps });
  same([results[0], results[2], results[4].status, results[5]], [{ id: 'I1' }, { id: 'I2' }, 'paid', { reopened: [JAN], dropped: [] }]);
  same(results[3].payouts.map(({ id, amount, status }) => [id, amount, status]), [['T1', 800, 'due']]);
  assert.equal(book.batch({ steps: Array(200).fill(item(1)) }).results.at(-1).id, 'I202');
  audit(book);
  stories(api, ['refusals', 'reopen', 'pay', 'refunds', 'items', 'leaves'], ({ options, calls, note }) => {
    const mine = api.createBook(options);
    let waiting = [];
    const flush = () => { if (waiting.length) same(mine.batch({ steps: waiting.map(bare) }).results, waiting.map(({ result }) => result), note); waiting = []; };
    for (const call of calls.filter(isWrite)) {
      if (call.code) {
        const error = refusal(() => mine.batch({ steps: [...waiting, call].map(bare) }));
        assert.deepEqual([error.code, error.index], [call.code, waiting.length], note);
      } else if (waiting.push(call) === 7) flush();
    }
    flush();
    replay(mine, ending(calls), note);
    audit(mine);
  });
});

point('[1.3, 1.9, 6.12, 9.2] a preview is the coming closing to the letter, and changes nothing', (api) => {
  const book = office(api, { rates: { USD: [2] } }), shares = parts('ann bob');
  const input = { id: 's1', date: '2026-01-10', amount: 10000, planId: 'ten', shares };
  book.addSale(input);
  input.amount = 1;
  shares[0].parts = 9;
  shares.pop();
  const before = book.exportBook(), seen = book.preview(), kept = plain(seen);
  seen.statements[0].lines[0].amount = 7;
  seen.payouts.length = 0;
  same([book.preview(), book.exportBook(), book.payouts(), book.ledger()], [kept, before, [], []]);
  const closed = close(book, JAN);
  same(closed, kept);
  same(closed.payouts.map(({ id, amount }) => [id, amount]), [['T1', 500], ['T2', 500]]);
  closed.payouts[0].status = 'paid';
  closed.statements[1].carry = 99;
  book.payouts()[0].amount = 1;
  audit(book);
  same(book.reopen({ month: JAN, reason: 'x' }).dropped, ['T1', 'T2']);
  same(book.preview(), { ...kept, version: 2, statements: kept.statements.map((one, index) => ({ ...one, version: 2, payoutId: `T${index + 3}` })),
    payouts: kept.payouts.map((one, index) => ({ ...one, version: 2, id: `T${index + 3}` })) });
  sell(book, 's2', '2026-01-11', 100, 'ann', { currency: 'USD' });
  same(refusal(() => book.preview()).missing, [{ currency: 'USD', month: JAN }]);
  stories(api, ['fx', 'gaps', 'reopen', 'payee', 'holdbacks'], ({ options, calls, note }) => {
    const mine = api.createBook(options);
    for (const call of calls) {
      if (call.op === 'close') {
        const text = mine.exportBook();
        replay(mine, [{ ...call, op: 'preview', input: {} }], note);
        assert.equal(mine.exportBook(), text);
      }
      if (isWrite(call)) replay(mine, [call], note);
    }
    audit(mine);
  });
});

point('[7.3, 7.7, 9.3, 9.4] a saved book holds the calls as they were written, and goes on like the one it came from', (api) => {
  const build = (shape) => {
    const book = api.createBook(shape({ home: 'EUR', digits: 2, firstMonth: JAN, payUnit: 1 }));
    book.addPerson(shape({ id: 'ann', name: 'Ann', start: '2025-01-01', currency: undefined }));
    book.setPlan(shape({ id: 'ten', from: JAN, tiers: [{ upTo: 5, bps: 1 }, { upTo: null, bps: 1000 }], clawbackDays: null }));
    book.batch(shape({ steps: [{ op: 'addSale', input: { id: 's1', date: '2026-01-10', amount: 10005, planId: 'ten', shares: [{ personId: 'ann', parts: 1 }] } }] }));
    book.importSales(shape({ text: `${HEADER}\nrefund,s1,2026-01-11,,,1,,\n`, dryRun: false }));
    book.importSales(shape({ text: `${HEADER}\n`, dryRun: true }));
    refused('ORDER', () => close(book, FEB));
    book.preview();
    close(book, JAN);
    book.reopen(shape({ month: JAN, reason: 'x' }));
    return book;
  };
  const book = build((value) => value), text = book.exportBook();
  assert.equal(build(turned).exportBook(), text);
  assert.ok(!text.includes('\n'));
  const log = logOf(text);
  assert.deepEqual(log.map(({ op }) => op), ['addPerson', 'setPlan', 'batch', 'importSales', 'close', 'reopen']);
  same([log[0].input, log[3].input], [{ id: 'ann', name: 'Ann', start: '2025-01-01' }, { text: `${HEADER}\nrefund,s1,2026-01-11,,,1,,\n` }]);
  const back = api.loadBook(text);
  same([back.payouts(), back.ledger(), back.statement({ personId: 'ann', month: JAN, version: 1 })], [book.payouts(), book.ledger(), book.statement({ personId: 'ann', month: JAN, version: 1 })]);
  same(close(back, JAN).payouts[0].id, 'T2');
  audit(back);
  stories(api, ['split', 'clawback', 'reopen', 'pay', 'corrections', 'refunds', 'items', 'payee'], ({ options, calls, note, nth }) => {
    const first = api.createBook(options), half = Math.floor((calls.length * (nth + 1)) / 14);
    replay(first, calls.slice(0, half), note);
    const second = api.loadBook(first.exportBook());
    for (const one of [first, second]) replay(one, calls.slice(half), note);
    assert.equal(second.exportBook(), first.exportBook(), note);
    same(logOf(first.exportBook()), calls.filter((call) => isWrite(call) && !call.code).map(bare), note);
    audit(second);
  });
});

point('[6.1, 9.1, 9.3, 9.5] a spoilt saved book is refused with the first entry that cannot have been written', (api) => {
  const book = office(api);
  sell(book, 's1', '2026-01-10', 10000);
  book.batch({ steps: [{ op: 'addItem', input: { personId: 'ann', date: '2026-01-10', amount: 5 } }] });
  close(book, JAN, FEB);
  const good = JSON.parse(book.exportBook()), last = good.log.length, load = (value) => {
    const error = refusal(() => api.loadBook(typeof value === 'string' ? value : JSON.stringify(value)));
    return [error.code, error.index];
  };
  const spoil = (index, entry) => load({ ...good, log: good.log.with(index, entry) });
  for (const root of ['{', 'null', '[]', { ...good, more: 1 }, { ...good, version: 2 }, { ...good, format: 'book' }, { ...good, log: {} }, { ...good, options: { ...good.options, digits: 4 } }]) {
    assert.deepEqual(load(root), ['IMPORT', null]);
  }
  for (const entry of [null, { op: 'preview', input: {} }, { op: 'close' }, { ...good.log[3], more: 1 }, { op: 'importSales', input: { text: HEADER, dryRun: true } },
    { op: 'toString', input: {} }]) {
    assert.deepEqual(spoil(3, entry), ['IMPORT', 3], JSON.stringify(entry));
  }
  assert.deepEqual(load({ ...good, log: good.log.toSpliced(last - 2, 1) }), ['IMPORT', last - 2]);
  assert.deepEqual(load({ ...good, log: [...good.log, good.log.at(-1), null] }), ['IMPORT', last]);
  assert.deepEqual(load({ ...good, log: good.log.toSpliced(2, 1) }), ['IMPORT', 2]);
  audit(api.loadBook(JSON.stringify(good)));
  const { int } = random(api.seed);
  stories(api, ['reopen', 'refunds', 'items', 'pay'], ({ options, calls, note }) => {
    const mine = api.createBook(options);
    replay(mine, calls.filter(isWrite), note);
    const saved = JSON.parse(mine.exportBook()), at = int(0, saved.log.length - 1), { op, input } = saved.log[at];
    assert.equal(api.loadBook(JSON.stringify(saved)).exportBook(), mine.exportBook());
    assert.deepEqual(load({ ...saved, log: saved.log.with(at, { op, input: { ...input, extra: 1 } }) }), ['IMPORT', at], note);
    const ends = saved.log.findLastIndex((entry) => entry.op === 'close');
    assert.deepEqual(load({ ...saved, log: saved.log.toSpliced(ends + 1, 0, saved.log[ends]) }), ['IMPORT', ends + 1], note);
  });
});

// The sales and refunds of a story as rows of a table, and the calls that have to come before them.
function tableOf({ options, calls }, rng) {
  const digits = Object.fromEntries([['EUR', options.digits], ...calls.filter(({ op }) => op === 'addCurrency').map(({ input }) => [input.code, input.digits])]);
  const before = calls.filter((call) => isWrite(call) && !call.code && !['addSale', 'addRefund', 'close'].includes(call.op)), model = new Model(options), currencies = {};
  for (const { op, input } of before) model[op](plain(input));
  const facts = calls.filter(({ op }) => op === 'addSale' || op === 'addRefund').flatMap((call) => (rng.chance(0.25) ? [call, call] : [call]));
  const rows = facts.map(({ op, input }) => {
    if (op === 'addSale') currencies[input.id] = input.currency;
    const { id, saleId, date, clientId = '', currency = '', amount, planId = '', shares = [] } = input;
    const text = [op === 'addSale' ? 'sale' : 'refund', id ?? saleId, date, clientId, currency, money(amount, digits[currency || currencies[saleId]]), planId,
      shares.map(({ personId, parts: count }) => `${personId}:${count}`).join(';')].join(',');
    try { model[op](plain(input)); } catch ({ code }) { return { op, input, text, code }; }
    return { op, input, text };
  });
  return { before, rows };
}

point('[1.4, 4.6, 9.6, 9.7] a table names every bad row by the call it stands for, as if the bad rows were not there', (api) => {
  const book = office(api, { rates: { JPY: [0], KWD: [3] } });
  sell(book, 'old', '2026-01-10', 2000, 'ann', { currency: 'KWD' });
  sell(book, 'gone', '2026-01-10', 2000);
  book.voidSale({ id: 'gone', date: '2026-01-10' });
  const rows = [
    ['sale,a1,2026-01-10,,JPY,100,ten,ann:1'], ['sale,a2,2026-01-10,,JPY,100.5,ten,ann:1', 'INVALID'], ['refund,a2,2026-01-10,,,1,,', 'NOT_FOUND'],
    ['refund,a1,2026-01-12,,,60,,'], ['refund,a1,2026-01-13,,,41,,', 'EXCEEDS'], ['refund,a1,2026-01-13,,,40,,'], ['refund,a1,2026-01-09,,,1.5,,', 'INVALID'],
    ['refund,a1,2026-01-09,,,1,,', 'EARLY'], ['sale,a1,2026-01-10,,,1,none,ann:1', 'EXISTS'], ['sale,a3,2026-01-10,,XXX,1.23456,ten,ann:1', 'NOT_FOUND'],
    ['refund,a3,2026-01-10,,,1.23456,,', 'NOT_FOUND'], ['sale,a4,2026-01-10,,,01.00,ten,ann:1', 'INVALID'], ['sale,a4,2026-01-10,,,1,ten,ann:01', 'INVALID'],
    ['sale,a4,2026-01-10,acme,,1,,ann:1', 'NO_TERMS'], [''], ['"sale","a4",2026-01-10,,,1,ten,"ann:1\n\n;bob:1"', 'INVALID'], ['sale,a4,2026-01-10,,,1,ten', 'INVALID'],
    ['refund,a1,2026-01-10,,JPY,1,,', 'INVALID'], ['sale,a4,2026-01-10,,,0.00,ten,ann:1', 'INVALID'], ['sale,a4,2026-01-10,,,1000000.01,ten,ann:1', 'INVALID'],
    ['refund,old,2026-01-10,,,1.005,,'], ['refund,old,2026-01-10,,,0.996,,', 'EXCEEDS'], ['refund,gone,2026-01-10,,,1,,', 'STATE'],
    ['sale,a4,2026-01-10,,,1000000,ten,"ann:1;bob:2"'], ['sale,a4,2026-01-10,,,1,ten,ann:1', 'EXISTS']];
  const problemsOf = (list, first = 2) => {
    let line = first;
    return list.flatMap(([text, code]) => { const at = line; line += text.split('\n').length; return code ? [{ line: at, code }] : []; });
  };
  const before = book.exportBook(), failing = (text) => [{}, { dryRun: true }].map((more) => {
    const error = refusal(() => book.importSales({ text, ...more }));
    assert.equal(error.code, 'IMPORT');
    return error.problems;
  });
  for (const end of ['\n', '\r\n']) {
    const text = `\uFEFF${end}${[HEADER, ...rows.map(([row]) => row)].join(end)}`;
    for (const problems of failing(text)) same(problems, problemsOf(rows, 3));
  }
  for (const [text, line] of [['', 1], ['\n\n', 1], [`\n\n${HEADER},more\nsale`, 3], [`\n${HEADER.replace('id', 'ID')}\nrefund,x`, 2]]) {
    same(failing(text), Array(2).fill([{ line, code: 'INVALID' }]));
  }
  assert.equal(book.exportBook(), before);
  audit(book);
  const rng = random(api.seed);
  stories(api, ['split', 'fx', 'refunds', 'clients'], (told) => {
    const { before: setUp, rows: table } = tableOf(told, rng), mine = api.createBook(told.options);
    replay(mine, setUp, told.note);
    const error = refusal(() => mine.importSales({ text: [HEADER, ...table.map(({ text }) => text)].join('\n') }));
    same(error.problems, problemsOf(table.map(({ text, code }) => [text, code])), told.note);
  });
});

point('[1.3, 4.7, 6.3, 9.7] an imported table is the same as its calls one by one, closed months and numbers included', (api) => {
  const book = office(api, { rates: { KWD: [3, '3'] } });
  book.setAgreement({ clientId: 'acme', from: JAN, planId: 'ten', shares: parts('ann bob') });
  sell(book, 's0', '2026-01-10', 10000);
  book.addRefund({ saleId: 's0', date: '2026-01-10', amount: 1000 });
  close(book, JAN);
  const good = `\uFEFF${HEADER}\r\n\r\nsale,s1,2026-01-20,acme,,50.5,,\r\n"refund",s0,2026-01-31,,,"10",,\r\nsale,s2,2026-02-01,,KWD,10.005,ten,bob:3;ann:1\r\nrefund,s1,2026-02-03,,,0.50,,`;
  const before = book.exportBook();
  refused('IMPORT', () => book.importSales({ text: `${good}\nrefund,s1,2026-02-03,,,50.01,,` }));
  same(book.importSales({ text: good, dryRun: true }), { sales: 2, refunds: 2 });
  assert.equal(book.exportBook(), before);
  refused('NOT_FOUND', () => book.sale({ id: 's1', asOf: FEB }));
  same(book.importSales({ text: good }), { sales: 2, refunds: 2 });
  same(logOf(book.exportBook()).slice(logOf(before).length), [{ op: 'importSales', input: { text: good } }]);
  close(book, FEB);
  assert.deepEqual([lines(book, FEB), lines(book, FEB, 'bob')], [['earned 2026-02 75', 'adjust 2026-01 150'], ['earned 2026-02 225', 'adjust 2026-01 250']]);
  same(book.addRefund({ saleId: 's1', date: '2026-02-03', amount: 1 }), { id: 'R4' });
  audit(api.loadBook(book.exportBook()));
  const rng = random(api.seed);
  stories(api, ['split', 'fx', 'refunds', 'clients'], (told) => {
    const { before: setUp, rows } = tableOf(told, rng), fine = rows.filter(({ code }) => !code), [mine, twin] = [1, 2].map(() => api.createBook(told.options));
    for (const one of [mine, twin]) { replay(one, setUp, told.note); close(one, JAN); }
    same(mine.importSales({ text: [HEADER, ...fine.map(({ text }) => text)].join('\r\n') }),
      { sales: fine.filter(({ op }) => op === 'addSale').length, refunds: fine.filter(({ op }) => op === 'addRefund').length });
    for (const { op, input } of fine) twin[op](input);
    for (const month of [FEB, MAR, APR]) same(close(mine, month), close(twin, month), told.note);
    audit(mine);
  });
});

// The three tables of 9.8, put together from the answers of the queries.
function tables(book, { digits, currencies, people, month }) {
  const text = (rows) => rows.map((row) => `${row.map((cell) => cell ?? '').join(',')}\r\n`).join(''), home = (amount) => money(amount, digits);
  const payouts = (list) => text([['id', 'month', 'version', 'person', 'amount', 'currency', 'payAmount', 'status', 'paidOn'],
    ...list.map((one) => [one.id, one.month, one.version, one.personId, home(one.amount), one.currency, money(one.payAmount, currencies[one.currency]), one.status, one.paidOn])]);
  const ledger = (list) => text([['seq', 'month', 'version', 'person', 'account', 'kind', 'origin', 'ref', 'amount'],
    ...list.map((row) => [row.seq, row.month, row.version, row.personId, row.account, row.kind, row.origin, row.ref, home(row.amount)])]);
  const statement = text([['person', 'kind', 'origin', 'ref', 'amount'], ...people.flatMap((personId) => {
    const one = book.statement({ personId, month });
    return [['opening', '', '', one.opening], ...one.lines.map(({ kind, origin, ref, amount }) => [kind, origin, ref, amount]), ...(one.paid ? [['paid', '', '', -one.paid]] : []),
      ...(one.payable ? [['payout', '', one.payoutId, -one.payable]] : []), ['carry', '', '', one.carry]].map(([kind, origin, ref, amount]) => [personId, kind, origin, ref, home(amount)]);
  })]);
  const ofMonth = (one) => one.month === month;
  return [[{ kind: 'payouts' }, payouts(book.payouts())], [{ kind: 'payouts', month }, payouts(book.payouts().filter(ofMonth))], [{ kind: 'statement', month }, statement],
    [{ kind: 'ledger' }, ledger(book.ledger())], [{ kind: 'ledger', month }, ledger(book.ledger().filter(ofMonth))]];
}

point('[6.8, 7.5, 9.8, 9.9, 9.10] the tables show the statement in force, in main units of each currency', (api) => {
  const book = office(api, { payUnit: 10, rates: { JPY: [0, '0.01'], KWD: [3, '2'] } }), item = (personId, amount) => book.addItem({ personId, date: '2026-01-10', amount });
  for (const [id, currency] of [['ann', 'JPY'], ['bob', 'KWD']]) book.updatePerson({ id, currency });
  item('ann', 1205);
  item('bob', -5);
  close(book, JAN);
  book.markPaid({ id: 'T1', date: '2026-02-01' });
  book.reopen({ month: JAN, reason: 'x' });
  refused('STATE', () => book.exportCsv({ kind: 'statement', month: JAN }));
  refused('INVALID', () => book.exportCsv({ kind: 'statement' }), () => book.exportCsv({ kind: 'closings' }));
  item('ann', 10);
  item('bob', 30);
  close(book, JAN);
  assert.equal(book.exportCsv({ kind: 'statement', month: JAN }), `${['person,kind,origin,ref,amount', 'ann,opening,,,0.00', 'ann,item,2026-01,I1,12.05', 'ann,item,2026-01,I3,0.10',
    'ann,paid,,,-12.00', 'ann,payout,,T2,-0.10', 'ann,carry,,,0.05',
    'bob,opening,,,0.00', 'bob,item,2026-01,I2,-0.05', 'bob,item,2026-01,I4,0.30', 'bob,payout,,T3,-0.20', 'bob,carry,,,0.05'].join('\r\n')}\r\n`);
  assert.equal(book.exportCsv({ kind: 'payouts', month: JAN }), `${['id,month,version,person,amount,currency,payAmount,status,paidOn', 'T1,2026-01,1,ann,12.00,JPY,1200,paid,2026-02-01',
    'T2,2026-01,2,ann,0.10,JPY,10,due,', 'T3,2026-01,2,bob,0.20,KWD,0.100,due,'].join('\r\n')}\r\n`);
  assert.ok(book.exportCsv({ kind: 'ledger', month: JAN }).includes('\r\n5,2026-01,1,ann,owed,payment,2026-01,T1,-12.00\r\n6,2026-01,1,ann,cash,payment,2026-01,T1,12.00\r\n'));
  assert.equal(book.exportCsv({ kind: 'payouts', month: FEB }).split('\r\n').length, 2);
  audit(book);
  stories(api, ['fx', 'payee', 'reopen', 'pay', 'items'], ({ options, calls, note }) => {
    const mine = api.createBook(options);
    replay(mine, calls.filter(isWrite), note);
    const month = mine.overview().closings.findLast(({ status }) => status === 'closed').month, people = ['Bob', 'ann', 'constructor', 'dan'];
    for (const [input, text] of tables(mine, { digits: options.digits, currencies: { EUR: options.digits, USD: 2, JPY: 0, KWD: 3 }, people, month })) {
      assert.equal(mine.exportCsv(input), text, note);
    }
    audit(mine);
  });
});

point('[2.7, 4.10, 5.8, 10.1, 10.2] a question about a past month sees no later fact and wants only its own rates', (api) => {
  const book = office(api, { people: ['ann', 'bob', 'eva'], rates: { USD: [2], CHF: [2] } });
  for (const personId of ['bob', 'ann']) book.setLead({ personId, from: JAN, leadId: 'eva', bps: 1000 });
  book.setGuarantee({ personId: 'eva', from: JAN, amount: 250 });
  sell(book, 'eur', '2026-01-10', 10000, 'ann bob');
  sell(book, 'chf', '2026-02-10', 10000, 'ann', { currency: 'CHF' });
  sell(book, 'usd', '2026-02-10', 10000, 'ann', { currency: 'USD' });
  book.voidSale({ id: 'usd', date: '2026-02-10' });
  book.addItem({ personId: 'ann', date: '2026-01-10', currency: 'USD', amount: 100 });
  book.addRefund({ saleId: 'eur', date: '2026-03-01', amount: 9960 });
  const eva = (asOf) => { const { overrides, guarantee, ...rest } = book.earnings({ personId: 'eva', month: JAN, asOf }); return [rest.allowed, overrides, guarantee]; };
  same(eva(JAN), [0, [{ personId: 'ann', amount: 50 }, { personId: 'bob', amount: 50 }], 150]);
  for (const asOf of [FEB, MAR]) same(refusal(() => eva(asOf)).missing, [{ currency: 'CHF', month: FEB }, { currency: 'USD', month: FEB }]);
  same(refusal(() => book.sale({ id: 'chf', asOf: MAR })).missing, [{ currency: 'CHF', month: FEB }]);
  refused('EARLY', () => book.sale({ id: 'chf', asOf: JAN }), () => book.earnings({ personId: 'ann', month: FEB, asOf: JAN }));
  assert.deepEqual([FEB, MAR].map((asOf) => book.sale({ id: 'eur', asOf }).commission), [1000, 4]);
  for (const currency of ['USD', 'CHF']) book.setRate({ currency, month: JAN, rate: '1' });
  same(eva(FEB), eva(JAN));
  same(eva(MAR), [0, [], 250]);
  close(book, JAN, FEB, MAR);
  assert.deepEqual(lines(book, MAR, 'eva'), ['override 2026-01 ann -50', 'override 2026-01 bob -50', 'guarantee 2026-01 100', 'guarantee 2026-03 250']);
  audit(book);
  stories(api, ['ask', 'fx', 'gaps', 'leads', 'guarantees', 'refunds', 'late']);
});

point('[1.2, 9.3, 9.7, 10.4, 10.5] the command line does what the book does, and a failure leaves the file alone', async ({ runCli, t, ...api }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splitbook-hidden-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const at = (name) => path.join(dir, name), file = at('book.json'), read = (name = file) => fs.readFileSync(name, 'utf8');
  const run = async (...argv) => {
    let out = '', err = '';
    const code = await runCli(argv, { stdout: { write: (text) => { out += text; } }, stderr: { write: (text) => { err += text; } } });
    if (code) assert.match(err, /^[A-Z_]+:[^\n]*\n?$/);
    return [code, out, err.split(':')[0]];
  };
  const answered = ([code, out, err], value) => {
    assert.match(out, /^[^\n]+\n$/);
    same([code, JSON.parse(out), err], [0, value, '']);
  };
  const call = (op, input, name = file) => run(name, 'call', op, ...(input === undefined ? [] : [JSON.stringify(input)]));
  const options = { home: 'EUR', digits: 2, firstMonth: JAN, payUnit: 1 };
  assert.deepEqual(await run(file, 'new', JSON.stringify(options)), [0, '{}\n', '']);
  const set = [['addPerson', { id: 'ann', name: 'Ann', start: '2025-01-01' }], ['setPlan', { id: 'ten', from: JAN, tiers: [{ upTo: null, bps: 1000 }], clawbackDays: null }]];
  for (const [op, input] of set) assert.deepEqual(await call(op, input), [0, '{}\n', '']);
  const csv = at('sales.csv');
  fs.writeFileSync(csv, `${HEADER}\nsale,s1,2026-01-10,,,100,ten,ann:1\n`);
  const first = read();
  for (const [argv, answer] of [[[file, 'new', JSON.stringify(options)], [1, '', 'EXISTS']],
    [[file, 'call', 'close', '{"month":"2026-02"}'], [1, '', 'ORDER']], [[file, 'call', 'preview', '{"x":1}'], [1, '', 'INVALID']], [[file, 'import', at('no.csv')], [1, '', 'NOT_FOUND']],
    [[file, 'csv', 'statement', JAN], [1, '', 'STATE']], [[file, 'csv', 'ledger'], [0, 'seq,month,version,person,account,kind,origin,ref,amount\r\n', '']],
    [[at('none.json'), 'call', 'overview'], [1, '', 'NOT_FOUND']], [[dir, 'call', 'overview'], [1, '', 'STORAGE']], [[csv, 'call', 'overview'], [1, '', 'IMPORT']],
    [[file, 'call', 'exportBook'], [0, `${JSON.stringify(first)}\n`, '']]]) {
    assert.deepEqual(await run(...argv), answer, argv.slice(1).join(' '));
    assert.equal(read(), first);
  }
  answered(await run(file, 'import', csv, '--dry-run'), { sales: 1, refunds: 0 });
  assert.equal(read(), first);
  const none = at('none.json');
  for (const argv of [[], [none], [none, 'open'], [none, 'call'], [none, 'call', 'toString'], [none, 'call', 'constructor'], [none, 'call', 'overview', '{'], [none, 'call', 'overview', '{}', '{}'],
    [none, 'new'], [none, 'new', '{'], [none, 'import', csv, '--dry'], [none, 'import'], [none, 'csv'], [none, 'csv', 'ledger', JAN, JAN]]) {
    assert.deepEqual(await run(...argv), [2, '', 'USAGE'], argv.slice(1).join(' '));
  }
  answered(await run(file, 'import', csv), { sales: 1, refunds: 0 });
  same(logOf(read()), [...set.map(([op, input]) => ({ op, input })), { op: 'importSales', input: { text: read(csv) } }]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['book.json', 'sales.csv']);
  const told = [];
  stories(api, ['reopen', 'pay', 'refunds'], (one) => told.push(one));
  for (const { options: own, calls, note, nth } of told.slice(0, 2)) {
    const name = at(`story${nth}.json`), writes = calls.filter(isWrite);
    await run(name, 'new', JSON.stringify(own));
    for (const { op, input, result, code } of [...writes, ...ending(calls)]) {
      const answer = await call(op, input, name);
      if (code) assert.deepEqual(answer, [1, '', code], `${note} ${op}`);
      else answered(answer, result);
    }
    same(logOf(read(name)), writes.filter(({ code }) => !code).map(bare));
    const ledger = JSON.parse((await call('ledger', undefined, name))[1]);
    assert.equal(ledger.reduce((total, { amount }) => total + amount, 0), 0);
  }
}, '../src/cli.js');
