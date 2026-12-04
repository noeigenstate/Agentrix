const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader, hookHarness } = require('./helpers/hook-harness.cjs');

// Keeping a memory is one quiet line in the conversation, never a document card: a memory_remember call by its key and summary (its note opens under
// it), a memory_recall call by its key, and a note written into Claude Code's own memory folder by its front matter. Other Markdown keeps its card.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const names = new Map();
const load = rendererLoader({
  '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', { className: 'md' }, text) },
  './useSeatNames.ts': { useSeatNames: () => names, useTeam: () => ({ names, conductor: false, lead: null }) },
}, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const i18n = load('src/shared/i18n.ts');
const { cliMemoryFile, memoryFront, memoryLine, memoryNoteOf, memoryOf } = load('src/shared/memory-steps.ts');
const { nativeEntries } = load('src/features/native-session/native-entries.ts');
const { ConversationFeed, ConversationDecorations } = load('src/features/reading/ConversationFeed.tsx');
const { previewable } = load('src/features/reading/FileCards.tsx');
const { MemoryLines } = load('src/features/reading/MemoryLine.tsx');

before(() => i18n.applyLanguage('zh'));

const json = value => JSON.stringify(value);
const NOTE = { key: 'release-flow', summary: '只发测试版，主人点头才发正式版', text: '测试版走 beta 分支。\n正式版等主人确认。', quote: '先别发正式版' };
const item = (id, content, status = 'completed') => ({ id, kind: 'tool', status, at: 1, content, deltas: {} });
const native = items => nativeEntries({ order: items.map(entry => entry.id), items: Object.fromEntries(items.map(entry => [entry.id, entry])), receipts: {},
  session: { state: 'running' }, turn: { running: false } });
const user = { id: 'u', at: 0, role: 'user', text: '记下来' };
const reader = { start: 0, status: null, running: false, beforeResult: null, afterResult: null };
const feed = (entries, main = false) => {
  const view = React.createElement(ConversationFeed, { entries, agent: 'claude', projectId: 'p', live: true, onError() {} });
  return renderToStaticMarkup(main ? React.createElement(ConversationDecorations.Provider, { value: reader }, view) : view);
};

test('a native memory call keeps its note on its step, the result’s key and summary winning, in every CLI’s spelling', () => {
  const [kept, again, recalled, wrapped] = native([
    item('a', { name: 'mcp__agentrix__memory_remember', input: json(NOTE), output: json({ key: NOTE.key, summary: NOTE.summary, updated: false }) }),
    item('b', { tool: 'memory_remember', server: 'agentrix', input: json({ ...NOTE, summary: 'old' }), output: json({ key: NOTE.key, summary: '新的说明', updated: true }) }),
    item('c', { name: 'mcp__agentrix__memory_recall', input: json({ key: NOTE.key }) }),
    item('d', { tool: 'memory_remember', server: 'agentrix_role', input: json({ key: 'k' }), output: json({ content: [{ type: 'text', text: json({ key: 'k', summary: 's', updated: true }) }] }) }),
  ]).map(entry => entry.tool);
  assert.deepEqual(kept.memory, { call: 'remember', ...NOTE, updated: false });
  assert.deepEqual([again.memory.summary, again.memory.updated], ['新的说明', true]);
  assert.deepEqual(recalled.memory, { call: 'recall', key: NOTE.key });
  assert.deepEqual(wrapped.memory, { call: 'remember', key: 'k', summary: 's', updated: true }, 'an MCP result with text parts');
  for (const [name, server] of [['agentrix.memory_remember'], ['mcp_agentrix_role_memory_remember'], ['memory_remember', 'agentrix']]) assert.ok(memoryNoteOf(name, server, {}), name);
  for (const [name, server] of [['mcp__github__memory_remember'], ['memory_remember', 'github'], ['memory_remember'], ['mcp__agentrix__memory_search']])
    assert.equal(memoryNoteOf(name, server, {}), null, name);
  const terminal = { kind: 'mcp', tool: 'mcp__agentrix__memory_recall', target: 'agentrix · memory_recall', detail: '', done: true };
  assert.deepEqual(memoryOf(terminal), { call: 'recall' }, 'a terminal step names only the tool');
});

test('the line says 已记住 / 已更新记忆 with key and summary and 取回记忆 with the key, in Chinese and English', t => {
  const remember = { call: 'remember', key: 'k', summary: 's', updated: false };
  assert.deepEqual([memoryLine(remember, i18n.t), memoryLine({ ...remember, updated: true }, i18n.t), memoryLine({ call: 'recall', key: 'k' }, i18n.t),
    memoryLine({ call: 'remember', updated: false }, i18n.t), memoryLine({ call: 'recall' }, i18n.t)],
  ['已记住：k — s', '已更新记忆：k — s', '取回记忆：k', '已记住', '取回记忆']);
  i18n.applyLanguage('en'); t.after(() => i18n.applyLanguage('zh'));
  assert.deepEqual([memoryLine(remember, i18n.t), memoryLine({ ...remember, updated: true }, i18n.t), memoryLine({ call: 'recall', key: 'k' }, i18n.t)],
    ['Remembered: k — s', 'Memory updated: k — s', 'Recalled memory: k']);
});

test('the feed draws a memory call as one line, in a split and in the main conversation, and its note opens under it', () => {
  const steps = native([
    item('a', { name: 'mcp__agentrix__memory_remember', input: json(NOTE), output: json({ key: NOTE.key, summary: NOTE.summary, updated: false }) }),
    item('b', { name: 'mcp__agentrix__memory_recall', input: json({ key: 'ui-decisions' }) }),
  ]);
  for (const main of [false, true]) {
    const html = feed([user, ...steps], main);
    assert.match(html, /<span>已记住：release-flow — 只发测试版，主人点头才发正式版<\/span>/, main ? 'main' : 'split');
    assert.match(html, /<span>取回记忆：ui-decisions<\/span>/);
    assert.match(html, /aria-expanded="false"/, 'the note opens only when clicked');
    assert.doesNotMatch(html, /file-card|memory_remember|先别发正式版/);
    // The main conversation shows no step of its own; a split keeps its group pill, its tree closed.
    assert.equal(/调用 2 个 MCP 工具/.test(html), !main);
  }
  const lines = renderToStaticMarkup(React.createElement(MemoryLines, { notes: steps, files: [], projectId: 'p', onError() {} }));
  assert.match(lines, /^<div class="reading-memory"><div class="reading-tools"><button type="button" class="reading-tools-head"/, 'the existing tool pill');
  assert.match(lines, /<div class="reading-tools-head is-static" title="取回记忆：ui-decisions">/, 'a recall has nothing to open');
});

test('a note opened shows the whole note and the owner’s words', () => {
  const real = React.useState;
  const [step] = native([item('a', { name: 'mcp__agentrix__memory_remember', input: json(NOTE), output: json({ key: NOTE.key, summary: NOTE.summary, updated: true }) })]);
  // The line's own state, opened: the only state a note line has.
  React.useState = initial => initial === false ? [true, () => {}] : real(initial);
  try {
    const html = renderToStaticMarkup(React.createElement(MemoryLines, { notes: [step], files: [], projectId: 'p', onError() {} }));
    assert.match(html, /<span>已更新记忆：release-flow — 只发测试版，主人点头才发正式版<\/span>/);
    assert.match(html, /aria-expanded="true"/); assert.match(html, /class="md">测试版走 beta 分支。/);
    assert.match(html, /<blockquote><small>主人原话<\/small>先别发正式版<\/blockquote>/);
  } finally { React.useState = real; }
});

test('a note written into Claude Code’s memory folder is told by where it is, gets no card, and its line reads its front matter', async t => {
  for (const file of ['C:/Users/<user>/.claude/projects/C--work-app/memory/release.md', '/home/<user>/.claude/projects/-work-app/memory/sub/x.md',
    'C:\\Users\\<user>\\.claude\\projects\\p\\memory\\MEMORY.md'])
    assert.ok(cliMemoryFile(file) && !previewable(file), file);
  for (const file of ['docs/memory/release.md', 'C:/work/app/notes.md', 'C:/Users/<user>/.claude/projects/p/notes.md', 'C:/work/memory.md', 'C:/Users/<user>/.claude/projects/p/memory/a.txt'])
    assert.ok(!cliMemoryFile(file), file);
  assert.ok(previewable('docs/memory/release.md') && previewable('C:/work/app/notes.md'), 'any other Markdown keeps its card');
  assert.deepEqual(memoryFront('---\nname: release-flow\ndescription: "只发测试版"\nmetadata:\n  type: project\n---\n\nbody'), { name: 'release-flow', description: '只发测试版' });
  assert.deepEqual(memoryFront('no front matter'), {});

  const memory = 'C:/Users/<user>/.claude/projects/C--work-app/memory/release.md';
  const write = (id, file) => ({ id, at: 1, role: 'tool', tool: { kind: 'edit', tool: 'Write', target: file, detail: '', done: true, failed: false, written: [file] } });
  for (const main of [false, true]) {
    const html = feed([user, write('w', memory), write('d', 'docs/plan.md')], main);
    assert.match(html, /<span>已记住：release<\/span>/, 'before the file is read, its name');
    assert.match(html, /aria-label="打开 plan\.md"/, 'the other Markdown still has its card');
    assert.doesNotMatch(html, /aria-label="打开 release\.md"|file-card-name"[^>]*>(?:<svg[^>]*><\/svg>)?release\.md/, 'the memory file has none');
  }

  let read;
  const excerpt = '---\nname: release-flow\ndescription: 只发测试版\n---\nbody';
  globalThis.window = { agentrix: { fileCard: async (projectId, file) => {
    read = [projectId, file];
    return { ok: true, value: { kind: 'markdown', path: file, outside: true, excerpt } };
  } } };
  t.after(() => { delete globalThis.window; });
  const namedState = Promise.withResolvers();
  const harness = hookHarness('src/features/reading/MemoryLine.tsx', { '@phosphor-icons/react': icons, './Markdown': { Markdown: () => null }, './i18n': i18n,
    './memory-steps.ts': load('src/shared/memory-steps.ts'), './file-popup': { showPopup() {} }, './ResultCard': { StepState: () => null },
    './result-round': { unconfirmed: () => false } }, {}, namedState.resolve);
  t.after(() => harness.dispose());
  assert.equal(harness.render('useMemoryFile', 'p', memory).result.line, '已记住：release');
  await namedState.promise;
  const named = harness.render('useMemoryFile', 'p', memory).result;
  assert.deepEqual(read, ['p', memory]);
  assert.equal(named.line, '已记住：release-flow — 只发测试版');
  assert.deepEqual(named.read, { name: 'release-flow', description: '只发测试版', path: memory, outside: true });
});
