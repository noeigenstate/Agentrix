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
const { briefOf, briefSections } = require('../integration/dispatch.cjs');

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

test('the shared part, up to the role card, is the prefix a Claude role takes as its system prompt; the rest is its first message', t => {
  const cwd = folder(t), id = randomUUID();
  const options = { agent: 'claude', cwd, allow: ['src/api/**'], role: '执行', shared: path.join(cwd, 'shared.md'), roleCard: '# Role: Backend\n\nDo it.' };
  const context = { id, memoryContext: `## Your task\n- ${id} | Items API` };
  const { prefix, body } = briefSections(options, Buffer.from('Write GET /items.'), null, context);
  assert.equal(briefOf(options, Buffer.from('Write GET /items.'), null, context).toString(), `${prefix}\n\n${body}`);
  assert.match(prefix, /^# Standing rules\n/);
  assert.ok(prefix.includes(SHARED) && prefix.endsWith('# Role: Backend\n\nDo it.'));
  for (const own of [id, 'src/api/**', 'Write GET /items.']) assert.ok(!prefix.includes(own) && body.includes(own), own);
  // Another role of the same seat in the same turn has the same prefix byte for byte.
  const other = briefSections({ ...options, allow: ['src/ui/**'] }, Buffer.from('Show the items.'), null, { id: randomUUID() });
  assert.equal(other.prefix, prefix);
});

test('files the scope names one by one are inlined as at launch, each up to 2 KiB and 8 KiB in all; globs and other files are not', t => {
  const cwd = folder(t);
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true }); fs.writeFileSync(path.join(cwd, file), text); };
  write('src/a.js', 'const fence = "```";\nmodule.exports = { fence };\n');
  write('src/big.js', 'x'.repeat(2049));
  write('src/glob.js', 'globbed');
  for (const name of ['c', 'd', 'e', 'f', 'g']) write(`src/${name}.js`, name.repeat(1900));
  fs.writeFileSync(path.join(path.dirname(cwd), `${path.basename(cwd)}-outside.txt`), 'outside');
  t.after(() => fs.rmSync(path.join(path.dirname(cwd), `${path.basename(cwd)}-outside.txt`), { force: true }));
  const allow = ['src/a.js', 'src/big.js', 'src/gl*.js', 'src/missing.js', `../${path.basename(cwd)}-outside.txt`,
    'src/c.js', 'src/d.js', 'src/e.js', 'src/f.js', 'src/g.js'];
  const { body, prefix } = briefSections({ agent: 'codex', cwd, allow, role: '执行' }, Buffer.from('Task.'), null);
  const text = body.toString();
  assert.ok(!prefix.includes('# Allowed file snapshots'));
  assert.match(text, /# Allowed file snapshots\n/);
  assert.ok(text.includes('## src/a.js\n\n````\nconst fence = "```";\nmodule.exports = { fence };\n````'), 'a longer fence keeps the file whole');
  for (const absent of ['## src/big.js', 'globbed', '## src/missing.js', 'outside\n']) assert.ok(!text.includes(absent), absent);
  const shown = ['c', 'd', 'e', 'f', 'g'].filter(name => text.includes(`## src/${name}.js`));
  assert.deepEqual(shown, ['c', 'd', 'e', 'f'], 'the 8 KiB budget ends the list');
  assert.ok(text.indexOf('# Allowed file snapshots') < text.indexOf('# Task\n\nTask.'));
  const readOnly = briefSections({ agent: 'codex', cwd, allow: [], readOnly: true, role: '审查' }, Buffer.from('Look.'), null);
  assert.doesNotMatch(readOnly.body.toString(), /Allowed file snapshots/);
});
