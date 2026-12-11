import test from 'node:test';
import assert from 'node:assert/strict';
import { book, member, setup } from './helpers.js';

test('hold place and list, notice list, text and --json', async t => {
  const env = setup(t);
  book(env, 'Dune');
  member(env, 'Ann');
  member(env, 'Bob');
  env.circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  assert.equal((await env.cli('hold', 'place', 'MB-0002', 'BK-0001')).stdout, 'hold HD-0001 waiting (#1) for BK-0001\n');
  assert.equal((await env.cli('hold', 'list')).stdout,
    'ID       BOOK     MEMBER   STATUS   POS  EXPIRES\nHD-0001  BK-0001  MB-0002  waiting  1    -\n');
  env.circulation.returnBook('LN-0001');
  assert.equal((await env.cli('hold', 'fulfill', 'BK-0001')).stdout, 'hold HD-0001 ready for MB-0002 until 2026-03-04\n');
  const notices = JSON.parse((await env.cli('notice', 'list', '--json')).stdout);
  assert.deepEqual(notices.map(item => [item.memberId, item.type]), [['MB-0002', 'hold.ready']]);
  assert.equal((await env.cli('notice', 'unread', 'MB-0002')).stdout, '1\n');
  assert.equal((await env.cli('notice', 'read', '--all', '--member', 'MB-0002')).stdout, 'marked 1 read for MB-0002\n');
});

test('usage mistakes exit 2', async t => {
  const env = setup(t);
  for (const argv of [['hold'], ['hold', 'place'], ['notice', 'read'], ['notice', 'read', 'NT-0001', '--all', '--member', 'MB-0001'], ['notice', 'read', '--all']]) {
    const out = await env.cli(...argv);
    assert.equal(out.code, 2, argv.join(' '));
    assert.match(out.stderr, /^error: /);
  }
  assert.equal((await env.cli('hold', 'claim', 'HD-0009')).code, 1);
});
