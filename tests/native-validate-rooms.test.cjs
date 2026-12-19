// Main's check of the drafts a window hands over during a switch: `rooms`, the messages to the roles, each whole and kept as it came.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validHandoff } = require('../electron/features/native-session/validate.cjs');

const PICTURE = 'data:image/png;base64,AAAA', LIMIT = 262144;
const room = more => ({ key: 'a1b2c3d4', text: '请核对', seats: ['backend'], withLead: false, images: [], ...more });
const accepts = rooms => validHandoff({ handoff: { changeId: 1, draft: { version: 0, text: '', images: [], undelivered: [], rooms } } });

test('a copy carries drafts to the roles with everything they say, one of pictures alone, and one nobody is known for', () => {
  const unsure = { seats: ['backend'], withLead: true };
  assert.equal(accepts([room({ quote: { who: '前端', excerpt: 'the plan' }, seats: ['backend', 'x-a0'], withLead: true, resendOf: 's:room:m1', images: [PICTURE],
    missingImages: 2, box: true, unsure })]), true);
  assert.equal(accepts([room({ text: '', images: Array(8).fill(PICTURE) }), room({ text: '', seats: [], missingImages: 1 }), room({ seats: [], runs: ['run-1'], resendOf: 'm1' })]), true);
  assert.equal(accepts(Array(100).fill(room())), true);
  assert.equal(validHandoff({ handoff: { changeId: 1, draft: { version: 0, text: '', images: [], undelivered: [] } } }), true, 'one without them, as before');
});

test('a copy with anything else in its drafts to the roles is refused', () => {
  const BAD = { 'another field': { note: 'x' }, 'no key': { key: '' }, 'words too long': { text: 'x'.repeat(LIMIT + 1) }, 'no seats': { seats: undefined }, 'a seat that is no id': { seats: ['a b'] },
    'no word on the lead': { withLead: undefined }, 'a quote of nobody': { quote: { excerpt: 'x' } }, 'a picture main does not take': { images: ['data:image/gif;base64,AAAA'] },
    'nine pictures': { images: Array(9).fill(PICTURE) }, 'a count below none': { missingImages: -1 },
    'a doubt of nobody by name': { unsure: true }, 'a doubt without a word on the lead': { unsure: { seats: ['backend'] } },
    'a doubt of one that is no id': { unsure: { seats: ['a b'], withLead: false } },
    'a run that is no id': { runs: ['a b'] }, 'a box that is no yes or no': { box: 'yes' }, 'a message that is no id': { resendOf: 'm 1' } };
  for (const [name, more] of Object.entries(BAD)) assert.equal(accepts([room(more)]), false, name);
  assert.equal(accepts(Array(101).fill(room())), false, 'more than a hundred');
  assert.equal(accepts({ 0: room() }), false, 'no list');
  assert.equal(accepts(Array(5).fill(room({ images: [`data:image/png;base64,${'A'.repeat(7 * 1024 * 1024)}`] }))), false, 'more than the whole answer may hold');
});
