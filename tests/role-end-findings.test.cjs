const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { isNoticeText, roleEndText } = require('../electron/features/agents/lead-runs.cjs');

const id = randomUUID(), event = { id, reason: 'exit', exitCode: 0 };
const asks = {
  needsDecision: [{ question: 'Which note?', options: [{ label: 'Keep', effect: 'as given' }], recommendation: 'Keep' }],
  needsApproval: [{ action: 'Drop the table', reason: 'migration' }],
};
const told = (extra, limit) => roleEndText(event, { seat: 'reviewer', answer: 'Passed.', source: 'finish-role', ...extra }, limit);
const notes = (findings, unverified = []) => ({ findings, verification: { ran: [], unverified } });

test('the notice of an end gives the findings, then the unverified items, one line each in the role\'s order, after what the lead must act on', () => {
  const text = told({ ...asks, ...notes(['The note of a return is empty.', 'Second\n  finding.', '  '], ['The SSH path.']) });
  assert.equal(text, [`[Agentrix] reviewer (${id}) · handed back`, 'Passed.',
    'Decision: Which note?\n- Keep: as given\nRecommendation: Keep', 'Approval: Drop the table\nmigration',
    'Findings:\n- The note of a return is empty.\n- Second finding.\nUnverified:\n- The SSH path.'].join('\n\n'));
  assert.equal(isNoticeText(text), true, 'it still reads as Agentrix\'s');
});

test('a result without findings or unverified items reads as before, also one with malformed fields', () => {
  const plain = `[Agentrix] reviewer (${id}) · handed back\n\nPassed.`;
  for (const extra of [{}, notes([]), { findings: null, verification: null }, { findings: 'x', verification: { unverified: [null, 3, ' '] } }]) {
    assert.equal(told(extra), plain);
  }
  assert.match(roleEndText(event, { answer: ' ', ...notes(['Lost?']) }), /Read it with role_result/, 'a result with no answer still sends the lead to it');
});

test('one role\'s findings stay within 2,000 characters; the first ones stay and the rest are counted beside role_result and the run', () => {
  const findings = Array.from({ length: 20 }, (_, index) => `${index} `.padEnd(400, 'x'));
  const text = told(notes(findings, ['Short.', 'y'.repeat(2000)])), added = text.slice(text.indexOf('Findings:'));
  assert.deepEqual([...added.matchAll(/^- (\d+) x/gm)].map(match => match[1]), ['0', '1', '2', '3']);
  assert.match(added, /^- Short\.$/m, 'an unverified item takes the room left');
  assert.ok(added.endsWith(`\n(Not shown: 16 findings, 1 unverified. Read them with role_result, run ${id}.)`), added.slice(-120));
  assert.ok(added.length <= 2200, `${added.length} characters`);
  assert.doesNotMatch(told(notes(['z'.repeat(1990)])), /Not shown/);
});

test('past a batch\'s share the findings go first: the answer, decisions and approvals stay whole and the rest is counted', () => {
  const answer = 'a'.repeat(2500), base = told({ answer, ...asks });
  const extra = { answer, ...asks, ...notes(['f'.repeat(900), 'g'.repeat(900)], ['Not run.']) }, share = 3000;
  const text = told(extra, Math.floor(share / 3));
  assert.equal(text, `${base}\n\n(Not shown: 2 findings, 1 unverified. Read them with role_result, run ${id}.)`);
  assert.ok(Buffer.byteLength(text) <= share);
  // Room for the answer but not for the count: the answer still wins.
  assert.equal(told(extra, Math.ceil(Buffer.byteLength(base) / 3)), base);
  // An answer over its share is cut as it was before findings were told.
  assert.equal(told(extra, 300), told({ answer, ...asks }, 300));
  assert.ok(told(extra, 300).length <= 300);
});
