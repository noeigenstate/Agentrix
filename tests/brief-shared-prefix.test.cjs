'use strict';
// The cards of one turn's roles begin with the same bytes, what every role reads alike (the standing rules, how to hand back,
// the project facts, the turn's shared text and the owner's words), and end with what is each role's own (its role card, task
// record, scope and brief), so a model's prompt cache can serve the common part (integration/dispatch.cjs briefOf).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { briefOf } = require('../integration/dispatch.cjs');

const SHARED = '# Project facts\n\nNode 24; tests run with node --test.\n\n# Shared brief\n\nGET /items returns { id, name }[].'
  + '\n\n# The owner\'s message\n\nBuild the list page and its API.';

function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-shared-prefix-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'shared.md'), SHARED);
  return root;
}

const card = (cwd, agent, { id, title, seat, allow, brief }) => briefOf(
  { agent, cwd, allow, role: '执行', shared: path.join(cwd, 'shared.md'), roleCard: `# Role: ${seat}\n\nDo the ${seat} part.` },
  Buffer.from(brief), null, { id, memoryContext: `## Your task\n- ${id} | ${title}` }).toString();

for (const agent of ['claude', 'codex']) {
  test(`${agent}: two roles of one turn share their cards up to the end of the shared part, and each one's own content comes after it`, t => {
    const cwd = folder(t);
    const roles = [
      { id: randomUUID(), title: 'Items API', seat: 'Backend', allow: ['src/api/**'], brief: 'Write GET /items.' },
      { id: randomUUID(), title: 'List page', seat: 'Frontend', allow: ['src/ui/**'], brief: 'Show the items.' },
    ];
    const [a, b] = roles.map(role => card(cwd, agent, role));
    let common = 0;
    while (common < a.length && a[common] === b[common]) common++;
    const sharedEnd = a.indexOf(SHARED) + SHARED.length;
    assert.ok(a.indexOf(SHARED) > 0 && sharedEnd <= common, 'the shared part lies inside the common prefix');
    assert.ok(a.indexOf('# Standing rules') < a.indexOf(SHARED) && a.indexOf('# Handing back') < a.indexOf(SHARED), 'the fixed rules come first');
    for (const [text, role] of [[a, roles[0]], [b, roles[1]]]) {
      for (const own of [role.id, role.title, `# Role: ${role.seat}`, role.allow[0], role.brief]) {
        assert.ok(text.indexOf(own) >= sharedEnd, `${own} comes after the common part`);
        assert.ok(!text.slice(0, common).includes(own), `${own} is not in the common prefix`);
      }
    }
  });
}

test('a card without shared text keeps its fixed rules first and its task last', t => {
  const cwd = folder(t);
  const text = briefOf({ agent: 'claude', cwd, allow: ['src/a.js'], role: '执行' }, Buffer.from('Fix a.'), null).toString();
  assert.match(text, /^# Standing rules\n/);
  assert.doesNotMatch(text, /# Shared brief/);
  assert.ok(text.endsWith('# Task\n\nFix a.'));
});
