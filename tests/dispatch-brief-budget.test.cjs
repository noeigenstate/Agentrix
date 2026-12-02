const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { briefOf } = require('../integration/dispatch.cjs');

// The largest role brief main's launch check accepts (its role-start limit).
const LAUNCH_LIMIT = 262144;
const POINTER = 'Read this file from the repository root before editing.';
const section = (file, text) => `# Module boundary: ${file}\n\n${text}`;

async function modules(t, sizes) {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-brief-budget-')));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const files = [], texts = {};
  for (const [index, size] of sizes.entries()) {
    const file = `m${index}/BOUNDARY.md`, head = `# Boundary: M${index}\n\n## Owns\n- \`m${index}/**\`\n\n`;
    texts[file] = head + 'x'.repeat(size - head.length);
    await fs.mkdir(path.join(cwd, `m${index}`));
    await fs.writeFile(path.join(cwd, file), texts[file] + '\n');
    files.push(file, `m${index}/a.js`);
  }
  const render = () => briefOf({ cwd, allow: sizes.map((_, index) => `m${index}/**`) }, Buffer.from('Task.'), null, { repo: { root: cwd, files } }).toString();
  return { texts, render };
}

test('matched module notes up to 32 KiB in all are inlined in full, as before', async t => {
  const { texts, render } = await modules(t, [16 * 1024, 16 * 1024]);
  const brief = render();
  for (const [file, text] of Object.entries(texts)) assert.ok(brief.includes(section(file, text) + '\n\n'), file);
  assert.ok(!brief.includes(POINTER));
});

test('matched module notes over 32 KiB in all are listed by location only', async t => {
  const { texts, render } = await modules(t, [16 * 1024, 16 * 1024 + 1]);
  const brief = render();
  for (const file of Object.keys(texts)) assert.ok(brief.includes(section(file, POINTER) + '\n\n'), file);
  assert.ok(!brief.includes('x'.repeat(64)), 'no module note body');
  assert.ok(Buffer.byteLength(brief) < 16 * 1024, `${Buffer.byteLength(brief)} bytes`);
});

test('a role allowed the whole repository gets a brief well inside the launch limit', () => {
  const cwd = path.resolve(__dirname, '..');
  const brief = briefOf({ cwd, allow: ['src/**', 'electron/**', 'integration/**', 'tests/**'] }, Buffer.from('Task.'));
  const text = brief.toString();
  assert.ok((text.match(/^# Module boundary: /gm) || []).length > 20, 'the wide scope matches most modules');
  assert.ok(text.includes(POINTER));
  assert.ok(brief.length < LAUNCH_LIMIT / 8, `${brief.length} bytes`);
});
