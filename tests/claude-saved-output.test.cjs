const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { createSecretCleaner } = require('../electron/features/claude-sdk/session.cjs');
const { savedNote, readSaved } = require('../electron/features/claude-sdk/saved-output.cjs');
const { sessionHistory } = require('../electron/features/claude-sdk/history.cjs');

const SESSION = '11111111-2222-4333-8444-555555555555', NOTE = '\n[输出已截断]';
const lines = count => Array.from({ length: count }, (_, index) => `line ${index}`).join('\n');
const reported = (file, text, after = '') =>
  `<persisted-output>\nOutput too large (40KB). Full output saved to: ${file}\n\nPreview (first 2KB):\n${text.slice(0, 2000)}\n...\n</persisted-output>${after}`;

function setup(t, clean, savedHere) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-saved-output-'))), before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const folder = path.join(home, 'projects', 'C--repo', SESSION, 'tool-results'), events = [];
  fs.mkdirSync(folder, { recursive: true });
  const normalize = createNormalizer((type, payload, extra) => { if (type === 'item.upsert') events.push({ payload, ...extra }); }, clean, undefined, savedHere);
  const save = (text, name = 'b1234.txt', where = folder) => { fs.writeFileSync(path.join(where, name), text); return path.join(where, name); };
  const call = { type: 'assistant', session_id: SESSION, message: { id: 'm', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'npm test' } }] } };
  const result = (content, persistedOutputPath, extra) => ({ type: 'user', uuid: 'u', session_id: SESSION, tool_use_result: { stdout: '', persistedOutputPath },
    message: { content: [{ type: 'tool_result', tool_use_id: 't', content }] }, ...extra });
  const outputs = () => events.filter(event => event.itemId === 't' && event.payload.status !== 'in-progress').map(event => event.payload.content.output);
  return { home, folder, events, normalize, save, call, result, outputs };
}
async function until(done) {
  for (let left = 200; left && !done(); left--) await new Promise(resolve => setTimeout(resolve, 10));
}
// What the result's own read gives, twice over: the normalizer's read of the same file began before both, so nothing follows it.
async function settled(message, shell = true) {
  const note = savedNote(message, message.message.content[0], shell);
  if (note) await readSaved(message, note);
  return note && readSaved(message, note);
}

test('a result Claude Code saved to a file shows its preview at once and then the whole output', async t => {
  const s = setup(t), text = lines(5000), file = s.save(text);
  s.normalize(s.call);
  s.normalize(s.result(reported(file, text, '\nShell cwd was reset to C:\\repo'), file));
  assert.equal(s.outputs().length, 1, 'the reply waits for no file');
  await until(() => s.outputs().length > 1);
  assert.equal(s.outputs()[1], `${text}\nShell cwd was reset to C:\\repo`);
  const { payload, replay } = s.events.at(-1);
  assert.deepEqual([payload.kind, payload.status, payload.content.command, payload.content.exitCode, replay], ['command', 'completed', 'npm test', 0, false]);
});

test('an output over the display limit is cut with a note, and no part of a secret is shown', async t => {
  const secret = 'sk-synthetic-secret-value', s = setup(t, createSecretCleaner(new Set([secret])));
  const text = `head ${secret} ${'日'.repeat(200000)}`, file = s.save(text);
  s.normalize(s.call); s.normalize(s.result(reported(file, text), file));
  await until(() => s.outputs().length > 1);
  const shown = s.outputs()[1];
  assert.ok(shown.endsWith(NOTE) && shown.length > 50000 && shown.length <= 65536);
  assert.ok(shown.startsWith('head <secret> 日') && !shown.includes('sk-syn'));
});

test('only the file reported for this result, in this session’s own tool-results folder, is read', async t => {
  const text = lines(5000);
  const kept = async (name, prepare) => t.test(name, async t => {
    const s = setup(t), { file, structured = file, preview = text } = prepare(s);
    const message = s.result(reported(file, preview), structured);
    s.normalize(s.call); s.normalize(message);
    assert.equal(await settled(message), null);
    assert.equal(s.outputs().length, 1); assert.match(s.outputs()[0], /^<persisted-output>/);
  });
  await kept('a file that is gone', s => ({ file: path.join(s.folder, 'gone.txt') }));
  await kept('a note the command printed itself', s => ({ file: s.save(text), structured: null }));
  await kept('a file that does not begin with the preview', s => ({ file: s.save(`other\n${text}`) }));
  await kept('another session’s folder', s => {
    const other = path.join(s.home, 'projects', 'C--repo', 'other-session', 'tool-results');
    fs.mkdirSync(other, { recursive: true });
    return { file: s.save(text, 'b1.txt', other) };
  });
  await kept('a file outside the folder', s => ({ file: s.save(text, 'b1.txt', s.home) }));
  await kept('a path that climbs out', s => { s.save(text, 'b1.txt', s.home); return { file: `${s.folder}${path.sep}${['..', '..', '..', '..', 'b1.txt'].join(path.sep)}` }; });
  await kept('a folder that is a link out', s => {
    const outside = path.join(s.home, 'outside');
    fs.mkdirSync(outside); s.save(text, 'b1.txt', outside);
    fs.rmdirSync(s.folder); fs.symlinkSync(outside, s.folder, 'junction');
    return { file: path.join(s.folder, 'b1.txt') };
  });
});

test('a tool that is no shell command opens only the file named by its own call', async t => {
  const text = lines(5000);
  for (const [name, structured] of [['mcp__s__t', undefined], ['mcp__s__t', 'forged'], ['Grep', undefined]]) {
    const s = setup(t), other = s.save(text, 'toolu_other.txt'), own = s.save(text, 't.txt');
    const call = { ...s.call, message: { id: 'm', content: [{ type: 'tool_use', id: 't', name, input: {} }] } };
    // An object the tool made up itself names no file either.
    const forged = s.result(reported(other, text), structured && other), { tool_use_result: _, ...plain } = forged;
    const message = structured ? forged : plain;
    s.normalize(call); s.normalize(message);
    assert.equal(await settled(message, false), null);
    assert.equal(s.outputs().length, 1); assert.match(s.outputs()[0], /^<persisted-output>/);
    s.normalize({ ...call, uuid: 'again' }); s.normalize({ ...plain, uuid: 'v', message: s.result(reported(own, text)).message });
    await until(() => s.outputs().length > 2);
    assert.equal(s.outputs().at(-1), text);
  }
});

test('a shell command without its structured result opens no other file it names', async t => {
  const s = setup(t), text = lines(5000), message = { ...s.result(reported(s.save(text), text)), tool_use_result: 'Error: Exit code 1' };
  s.normalize(s.call); s.normalize(message);
  assert.equal(await settled(message), null);
  assert.equal(s.outputs().length, 1);
});

test('an SSH conversation keeps the preview, though a file of the same path is on this computer', async t => {
  const s = setup(t, undefined, false), text = lines(5000), message = s.result(reported(s.save(text), text), path.join(s.folder, 'b1234.txt'));
  s.normalize(s.call); s.normalize(message);
  assert.notEqual(await settled(message), null, 'the file could be read');
  assert.equal(s.outputs().length, 1); assert.match(s.outputs()[0], /^<persisted-output>/);
});

test('a turn that ended before the file was read stays ended', async t => {
  const s = setup(t), text = lines(5000), file = s.save(text);
  const message = s.result(reported(file, text), file);
  s.normalize(s.call); s.normalize(message); s.normalize({ type: 'result' });
  assert.equal((await settled(message)).text, text);
  assert.equal(s.outputs().length, 1);
});

test('a saved file that begins with a byte-order mark is shown whole, also when the preview leaves the mark out', async t => {
  for (const mark of ['\ufeff', '']) {
    const s = setup(t), text = lines(5000), file = s.save(`\ufeff${text}`);
    s.normalize(s.call); s.normalize(s.result(reported(file, mark + text), file));
    await until(() => s.outputs().length > 1);
    assert.ok(s.outputs()[1]?.endsWith(text));
  }
});

test('a reopened conversation keeps the previews: no saved file is read for it', async t => {
  const s = setup(t), text = lines(5000), file = s.save(text, 't.txt'), { tool_use_result: _, ...saved } = s.result(reported(file, text));
  const history = await sessionHistory({ getSessionMessages: async () => [s.call, saved] }, { cwd: s.home, env: { CLAUDE_CONFIG_DIR: s.home } }, SESSION);
  assert.deepEqual(history, [s.call, saved]);
  for (const message of history) s.normalize({ ...message, isReplay: true });
  assert.notEqual(await settled(saved), null, 'the file could be read');
  assert.equal(s.outputs().length, 1); assert.match(s.outputs()[0], /^<persisted-output>/);
});
