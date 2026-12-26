const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { TEXT_PAGE_BYTES: pageBytes, readProjectFile } = require('../electron/project-files.cjs');
const { typedPage } = rendererLoader({ '@phosphor-icons/react': {}, './platform': {}, './CodeEditor': {}, './editor-commands': {}, './i18n': {} })('src/features/files/FilePreview.tsx');

function popupModule(bridge) {
  const filename = path.resolve('src/features/files/file-popup.ts'), mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod);
  mod.require = dependency => dependency === 'react' ? { useSyncExternalStore: (subscribe, snapshot) => {
    subscribe(() => { const target = snapshot(); if (target) bridge.showPopup?.(target); else bridge.closePopup?.(); });
    return snapshot();
  } } : original(dependency);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  mod.exports.usePopup();
  return mod.exports;
}

// Exercise the real component's handlers, effects and async continuations without Electron or a desktop.
// Only React's hook host and unrelated child renderers are substituted; no save/load logic is copied here.
function component(file, name, props, bridge) {
  const slots = [], listeners = new Map(), timers = new Map();
  let cursor = 0, effects = [], changed = false, tree, mounted = true, guard, timerId = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const hooks = {
    ...React, lazy: () => function Markdown() {},
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
      return [slots[index].value, value => {
        assert.ok(mounted, 'no state update after unmount');
        const next = typeof value === 'function' ? value(slots[index].value) : value;
        if (!Object.is(next, slots[index].value)) { slots[index].value = next; changed = true; }
      }];
    },
    useRef(initial) { return slots[cursor++] ||= { current: initial }; },
    useMemo(make, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { value: make(), deps }; return slots[index].value; },
    useEffect(make, deps) {
      const index = cursor++, before = slots[index];
      if (!before || !same(before.deps, deps)) {
        slots[index] = { deps };
        effects.push(() => { before?.cleanup?.(); slots[index].cleanup = make(); });
      }
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const oldWindow = global.window, oldDocument = global.document;
  const oldSetTimeout = global.setTimeout, oldClearTimeout = global.clearTimeout;
  global.setTimeout = callback => { const id = ++timerId; timers.set(id, callback); return id; };
  global.clearTimeout = id => timers.delete(id);
  global.window = {
    agentrix: bridge,
    addEventListener(type, callback) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(callback); },
    removeEventListener(type, callback) { listeners.get(type)?.delete(callback); },
  };
  global.document = { activeElement: null, hasFocus: () => false };
  const filename = path.resolve('src/features/files', file), mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod);
  mod.require = dependency => dependency === 'react' ? hooks
    : dependency === 'react-dom' ? { flushSync(run) { run(); render(); } }
    : dependency === '@phosphor-icons/react' ? new Proxy({}, { get: () => () => null })
    : dependency.endsWith('/platform') ? { commandShortcut: key => '⌘' + key }
    : dependency === './CodeEditor' ? { CodeEditor() {}, findConflicts: () => [] }
    : dependency === './editor-commands' || dependency.endsWith('.css') ? {}
    : dependency === './FilePreview' ? { TextContent: function TextContent() {}, typedPage }
    : dependency === './file-popup' ? popupModule(bridge)
    : dependency.endsWith('/ready-view') ? { readyView: () => function Markdown() {} }
    : dependency.endsWith('/useSlow') ? { useSlow: busy => busy }
    : dependency.endsWith('/i18n') ? { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) }
    : original(dependency);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  props = { ...props, registerGuard: value => { guard = value; } };
  const render = () => {
    let count = 0;
    do { assert.ok(++count < 30, 'render settles'); cursor = 0; changed = false; tree = mod.exports[name](props); const pending = effects; effects = []; pending.forEach(effect => effect()); } while (changed);
    return tree;
  };
  const settle = async () => { for (let i = 0; i < 16; i++) { await Promise.resolve(); if (mounted) render(); } };
  const dispose = () => { if (!mounted) return; for (const slot of slots) slot?.cleanup?.(); mounted = false; };
  return {
    render, settle, get tree() { return tree; }, get timers() { return timers.size; }, get guard() { return guard; },
    update(patch) { props = { ...props, ...patch }; render(); },
    tick() { const pending = [...timers.values()]; timers.clear(); pending.forEach(callback => callback()); render(); },
    event(type, value) { for (const callback of listeners.get(type) || []) callback(value); render(); },
    dispose,
    restore() { dispose(); global.window = oldWindow; global.document = oldDocument; global.setTimeout = oldSetTimeout; global.clearTimeout = oldClearTimeout; },
  };
}
function elements(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(elements);
  return [node, ...elements(node.props?.children)];
}
const find = (ui, predicate) => elements(ui.tree).find(predicate);
const textarea = ui => find(ui, node => node.type === 'textarea');
const button = (ui, label) => find(ui, node => node.type === 'button' && (node.props['aria-label'] === label || node.props.children === label));
const text = ui => elements(ui.tree).flatMap(node => [node.props?.children].flat()).filter(value => typeof value === 'string').join(' ');
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function preview(content, revision = 'r1', kind = 'text', index = 0, count = 1, id = `${kind}-${revision}-${index}`) {
  const byteStart = index * pageBytes, byteEnd = byteStart + Buffer.byteLength(content);
  return { ok: true, value: { kind, content, revision, name: 'test.txt', path: 'test.txt', size: byteEnd + (count - index - 1) * pageBytes, modifiedAt: 1,
    page: { index, count, byteStart, byteEnd, pageBytes, bom: 0, encoding: 'utf8' }, ...(kind === 'text' ? {} : { url: `project-preview://${id}/test.md`, previewId: id }) } };
}
const keyEvent = () => ({ ctrlKey: true, key: 's', preventDefault() {}, stopPropagation() {} });
function editor(autoSave = true, overrides = {}) {
  const saves = [], dirties = [], closed = [], confirms = [];
  const bridge = {
    readFile: async () => preview('original'),
    saveFile(...args) { const pending = deferred(); saves.push({ ...pending, args }); return pending.promise; },
    editorDirty(value) { dirties.push(value); }, gitStatus: async () => ({ ok: false }),
    closePreview: async id => { closed.push(id); },
    confirmEditorClose: async () => { confirms.push(true); return { ok: true, value: 'cancel' }; },
    ...overrides,
  };
  const ui = component('FilePreview.tsx', 'FilePreview', { projectId: 'p', filePath: 'test.txt', autoSave, onClose() {}, onError() {}, onOpenLink() {} }, bridge);
  const edit = value => { textarea(ui).props.onChange({ target: { value } }); ui.render(); };
  const save = () => { textarea(ui).props.onKeyDown(keyEvent()); ui.render(); };
  return Object.assign(ui, { saves, dirties, closed, confirms, edit, save });
}

test('autosave drains edits whose debounce expired during a slow save, using each returned revision', async t => {
  const ui = editor(); t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); ui.tick(); assert.equal(ui.saves.length, 1);
  assert.equal(textarea(ui).props.disabled, false, 'quiet save keeps editor enabled');
  ui.edit('B'); ui.tick(); assert.equal(ui.saves.length, 1, 'no parallel writes');
  ui.saves[0].resolve(preview('A', 'r2')); await ui.settle();
  assert.equal(ui.saves.length, 2, 'latest draft follows the completed save without another keystroke');
  assert.deepEqual(ui.saves[1].args, ['p', 'test.txt', 0, 'r2', 'B']);
  assert.equal(textarea(ui).props.value, 'B'); assert.equal(ui.dirties.at(-1), true);
  assert.ok(!text(ui).includes('已自动保存'), 'no saved notice for an unsaved newer draft');
  ui.edit('C'); ui.tick(); assert.equal(ui.saves.length, 2);
  ui.saves[1].resolve(preview('B', 'r3')); await ui.settle();
  assert.deepEqual(ui.saves[2].args, ['p', 'test.txt', 0, 'r3', 'C']);
  ui.saves[2].resolve(preview('C', 'r4')); await ui.settle(); ui.tick(); await ui.settle();
  assert.equal(ui.saves.length, 3); assert.equal(ui.dirties.at(-1), false); assert.match(text(ui), /已自动保存/);
});

test('a failed drain preserves the draft and stops until a new edit or explicit save', async t => {
  const ui = editor(); t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); ui.tick(); ui.edit('B'); ui.tick();
  ui.saves[0].resolve(preview('A', 'r2')); await ui.settle();
  ui.saves[1].resolve({ ok: false, error: 'changed on disk' }); await ui.settle(); ui.tick(); await ui.settle();
  assert.equal(ui.saves.length, 2); assert.equal(ui.timers, 0); assert.equal(textarea(ui).props.value, 'B');
  assert.equal(ui.dirties.at(-1), true); assert.match(text(ui), /changed on disk/);
  ui.save(); assert.deepEqual(ui.saves[2].args.slice(-2), ['r2', 'B']);
  ui.saves[2].resolve(preview('B', 'r3')); await ui.settle();
  assert.match(text(ui), /已保存/); assert.equal(ui.dirties.at(-1), false);
});

test('reverting the draft during a quiet write still guards close until the revert is saved', async t => {
  const ui = editor(); t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); ui.tick(); ui.edit('original');
  assert.equal(ui.dirties.at(-1), true, 'native close/file operations must still wait for the write');
  let prevented = false;
  ui.event('beforeunload', { preventDefault() { prevented = true; } }); assert.equal(prevented, true);
  ui.saves[0].resolve(preview('A', 'r2')); await ui.settle();
  assert.deepEqual(ui.saves[1].args.slice(-2), ['r2', 'original']);
  assert.equal(textarea(ui).props.disabled, false); assert.equal(ui.dirties.at(-1), true);
  ui.saves[1].resolve(preview('original', 'r3')); await ui.settle();
  assert.equal(ui.dirties.at(-1), false); assert.equal(await ui.guard(), true);
});

test('autosave off leaves new edits dirty; manual Ctrl+S uses the saved revision', async t => {
  const ui = editor(); t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); ui.tick(); ui.edit('B'); ui.update({ autoSave: false });
  ui.saves[0].resolve(preview('A', 'r2')); await ui.settle(); ui.tick(); ui.event('blur');
  assert.equal(ui.saves.length, 1); assert.equal(textarea(ui).props.value, 'B');
  assert.equal(await ui.guard(), false); assert.equal(ui.confirms.length, 1);
  ui.save(); assert.equal(textarea(ui).props.disabled, true);
  assert.deepEqual(ui.saves[1].args.slice(-2), ['r2', 'B']);
  ui.saves[1].resolve(preview('B', 'r3')); await ui.settle();
  assert.equal(textarea(ui).props.disabled, false); assert.equal(await ui.guard(), true);
});

test('Ctrl+S joins and flushes an in-flight quiet save even when autosave is switched off', async t => {
  const ui = editor(); t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); ui.tick(); ui.edit('B'); ui.update({ autoSave: false }); ui.save();
  assert.equal(ui.saves.length, 1); assert.equal(textarea(ui).props.disabled, true);
  ui.saves[0].resolve(preview('A', 'r2')); await ui.settle();
  assert.deepEqual(ui.saves[1].args.slice(-2), ['r2', 'B']);
  ui.saves[1].resolve(preview('B', 'r3')); await ui.settle();
  assert.equal(await ui.guard(), true); assert.match(text(ui), /已保存/);
});

test('guard waits for the latest draft and refuses navigation if the drain fails', async t => {
  const ui = editor(); t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); ui.tick(); ui.edit('B'); ui.tick();
  let decision; const leaving = ui.guard().then(value => { decision = value; });
  ui.saves[0].resolve(preview('A', 'r2')); await ui.settle(); assert.equal(decision, undefined);
  ui.saves[1].resolve({ ok: false, error: 'no permission' }); await leaving; await ui.settle();
  assert.equal(decision, false); assert.equal(textarea(ui).props.value, 'B');
  ui.save(); ui.saves[2].resolve(preview('B', 'r3')); await ui.settle();
  assert.equal(await ui.guard(), true);
});

test('manual saves work with autosave initially off and no blur/timer writes', async t => {
  const ui = editor(false); t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); assert.equal(ui.timers, 0); ui.event('blur'); assert.equal(ui.saves.length, 0);
  ui.save(); ui.saves[0].reject(new Error('write failed')); await ui.settle();
  assert.match(text(ui), /write failed/); assert.equal(textarea(ui).props.disabled, false);
  assert.equal(textarea(ui).props.value, 'A'); assert.equal(await ui.guard(), false);
});

test('guard starts a save before the debounce and drains edits before allowing close', async t => {
  const ui = editor(); t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); let decision;
  const leaving = ui.guard().then(value => { decision = value; });
  assert.equal(ui.saves.length, 1); ui.edit('B'); ui.tick();
  ui.saves[0].resolve(preview('A', 'r2')); await ui.settle(); assert.equal(decision, undefined);
  ui.saves[1].resolve(preview('B', 'r3')); await leaving; await ui.settle();
  assert.equal(decision, true); assert.equal(ui.confirms.length, 0);
});

test('editor page navigation waits for all drafts, then reads the new page', async t => {
  const reads = [];
  const ui = editor(true, { readFile: async (...args) => { reads.push(args); return preview(`page ${reads.length}`, 'r1', 'text', reads.length - 1, 3); } });
  t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); ui.tick(); ui.edit('B'); ui.tick();
  button(ui, '下一页').props.onClick(); ui.render();
  ui.saves[0].resolve(preview('A', 'r2', 'text', 0, 3)); await ui.settle(); assert.equal(reads.length, 1);
  ui.saves[1].resolve(preview('B', 'r3', 'text', 0, 3)); await ui.settle();
  assert.deepEqual(reads[1], ['p', 'test.txt', { byteStart: 1 }]); assert.equal(textarea(ui).props.value, 'page 2');
});

test('navigation uses the saved range even when the displayed page changes or a page was emptied', async t => {
  const reads = [];
  const ui = editor(false, { readFile: async (_, __, request) => {
    reads.push(request);
    return preview('page', 'r1', 'text', reads.length === 2 ? 1 : 0, 3);
  } });
  t.after(() => ui.restore()); ui.render(); await ui.settle();
  const click = async label => {
    const control = button(ui, label);
    assert.equal(control.props.disabled, false);
    control.props.onClick(); await ui.settle();
  };
  await click('下一页');
  ui.edit('saved'); ui.save();
  const moved = preview('saved', 'r2', 'text', 2, 3);
  ui.saves[0].resolve(moved); await ui.settle();
  await click('上一页');
  assert.deepEqual(reads[2], { byteEnd: moved.value.page.byteStart });
  ui.edit(''); ui.save();
  const empty = preview('', 'r3');
  empty.value.size = 8;
  ui.saves[1].resolve(empty); await ui.settle();
  await click('下一页');
  assert.deepEqual(reads[3], { byteStart: 0 });
  jump(ui, 2); await ui.settle();
  assert.equal(reads[4], 1, 'a typed page number is read by count, not from an edge the window worked out');
});

test('the last-page button reads up to the file end, and a typed last page number is read by count like any other', async t => {
  const reads = [], first = preview('a'.repeat(pageBytes), 'r1', 'text', 0, 3);
  first.value.size = 2 * pageBytes + 3;
  const ui = editor(false, { readFile: async (_, __, request) => { reads.push(request); return first; } });
  t.after(() => ui.restore()); ui.render(); await ui.settle();
  button(ui, '末页').props.onClick(); await ui.settle();
  jump(ui, 3); await ui.settle();
  assert.deepEqual(reads.slice(1), [{ byteEnd: first.value.size }, 2]);
});

test('discard after an in-flight save restores the most recently saved baseline', async t => {
  const ui = editor(true, { confirmEditorClose: async () => ({ ok: true, value: 'discard' }) });
  t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); ui.tick(); ui.edit('B'); ui.update({ autoSave: false });
  const leaving = ui.guard(); ui.saves[0].resolve(preview('A', 'r2')); await leaving; await ui.settle();
  assert.equal(textarea(ui).props.value, 'A'); assert.equal(ui.dirties.at(-1), false); assert.equal(ui.saves.length, 1);
});

test('save success from an old file cannot change a new file or its dirty state', async t => {
  const ui = editor(true, { readFile: async (_, file) => preview(file === 'test.txt' ? 'original' : 'new file') });
  t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); ui.tick(); ui.update({ projectId: 'other', filePath: 'other.txt' }); await ui.settle();
  ui.edit('new draft');
  ui.saves[0].resolve(preview('A', 'r2', 'markdown', 0, 1, 'old-save-resource')); await ui.settle();
  assert.equal(textarea(ui).props.value, 'new draft'); assert.equal(ui.dirties.at(-1), true);
  assert.equal(ui.closed.filter(id => id === 'old-save-resource').length, 1);
  assert.ok(!text(ui).includes('已自动保存'));
  ui.tick(); assert.deepEqual(ui.saves[1].args, ['other', 'other.txt', 0, 'r1', 'new draft']);
  ui.saves[1].resolve(preview('new draft', 'r2')); await ui.settle();
});

test('pending saves and reads settle safely after the editor unmounts', async t => {
  const ui = editor(); t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('A'); ui.save(); ui.dispose();
  ui.saves[0].resolve(preview('A', 'r2', 'markdown', 0, 1, 'after-unmount')); await ui.settle();
  assert.deepEqual(ui.closed, ['after-unmount']);
});

test('old file failures and late reads do not overwrite the new file session', async t => {
  const reads = [];
  const ui = editor(true, { readFile: () => { const pending = deferred(); reads.push(pending); return pending.promise; } });
  t.after(() => ui.restore()); ui.render();
  reads[0].resolve(preview('original')); await ui.settle(); ui.edit('A'); ui.save();
  ui.update({ filePath: 'new.md' }); reads[1].resolve(preview('new content')); await ui.settle();
  ui.saves[0].reject(new Error('old failure')); await ui.settle();
  assert.equal(textarea(ui).props.value, 'new content'); assert.equal(textarea(ui).props.disabled, false);
  assert.ok(!text(ui).includes('old failure'));
  ui.update({ filePath: 'pending.md' }); ui.update({ filePath: 'latest.md' });
  reads[3].resolve(preview('latest content')); await ui.settle();
  reads[2].resolve(preview('stale', 'r1', 'markdown', 0, 1, 'stale-read')); await ui.settle();
  assert.equal(textarea(ui).props.value, 'latest content'); assert.deepEqual(ui.closed, ['stale-read']);
});

function popup() {
  const reads = [], closed = [], navigation = [], closes = [], links = [];
  const target = { kind: 'file', projectId: 'p', path: 'large.md' };
  const ui = component('FilePopup.tsx', 'FilePopup', { target, onError() {} }, {
    readFile(...args) { const pending = deferred(); reads.push({ ...pending, args }); return pending.promise; },
    closePreview: async id => { closed.push(id); },
    openLink: async (id, link) => { links.push([id, link]); return { ok: true, value: { kind: 'file', path: link } }; },
    showPopup: value => navigation.push(value), closePopup: () => closes.push(true),
  });
  return Object.assign(ui, { reads, closed, navigation, closes, links, target });
}
const pageForm = ui => find(ui, node => node.type === 'form');
function jump(ui, page) {
  find(ui, node => node.type === 'input').props.onChange({ target: { value: String(page) } }); ui.render();
  pageForm(ui).props.onSubmit({ preventDefault() {} }); ui.render();
}

test('text popup reads selected bounded pages with keyboard jump, first/last and clear counts', async t => {
  const ui = popup(); t.after(() => ui.restore()); ui.render();
  assert.deepEqual(ui.reads[0].args, ['p', 'large.md', 0]);
  ui.reads[0].resolve(preview('first', 'r1', 'text', 0, 8)); await ui.settle();
  assert.equal(button(ui, '首页').props.disabled, true); assert.match(text(ui), /\/ 8 页/);
  jump(ui, 5); assert.deepEqual(ui.reads[1].args, ['p', 'large.md', 4]);
  assert.match(text(ui), /正在读取文件/); assert.equal(button(ui, '下一页').props.disabled, true);
  ui.reads[1].resolve(preview('fifth', 'r1', 'text', 4, 8)); await ui.settle();
  assert.equal(find(ui, node => node.type?.name === 'TextContent').props.content, 'fifth');
  assert.equal(find(ui, node => node.type === 'input').props.value, '5');
  button(ui, '末页').props.onClick(); ui.render();
  assert.deepEqual(ui.reads[2].args, ['p', 'large.md', 7]);
  ui.reads[2].resolve(preview('last', 'r1', 'text', 7, 8)); await ui.settle();
  assert.equal(button(ui, '下一页').props.disabled, true);
  button(ui, '上一页').props.onClick(); ui.render(); assert.equal(ui.reads[3].args[2], 6);
  ui.reads[3].resolve(preview('six', 'r1', 'text', 6, 8)); await ui.settle();
  jump(ui, 999); assert.equal(ui.reads[4].args[2], 7);
  ui.reads[4].resolve(preview('last', 'r1', 'text', 7, 8)); await ui.settle();
  button(ui, '首页').props.onClick(); ui.render(); assert.equal(ui.reads[5].args[2], 0);
});

test('popup: a page number out of range goes to the nearest page and the box says so; an empty box gets the shown page back', async t => {
  const ui = popup(); t.after(() => ui.restore()); ui.render();
  const typed = () => find(ui, node => node.type === 'input').props.value;
  ui.reads[0].resolve(preview('first', 'r1', 'text', 0, 3)); await ui.settle();
  assert.equal(pageForm(ui).props.noValidate, true, 'the browser shows no message of its own');
  for (const wrong of [0, -4, '']) { jump(ui, wrong); assert.deepEqual([typed(), ui.reads.length], ['1', 1], `"${wrong}"`); }
  jump(ui, 99); assert.deepEqual([typed(), ui.reads[1].args[2]], ['3', 2]);
  ui.reads[1].resolve(preview('last', 'r1', 'text', 2, 3)); await ui.settle();
  for (const wrong of [99, '']) { jump(ui, wrong); assert.deepEqual([typed(), ui.reads.length], ['3', 2], `"${wrong}"`); }
  jump(ui, 2.5); assert.deepEqual([typed(), ui.reads[2].args[2]], ['2', 1]);
});

test('editor: a page number out of range reads the nearest page, and an empty box reads nothing and gets the shown page back', async t => {
  const reads = [], file = editor(false, { readFile: async (_, __, page) => { reads.push(page); return preview('page', 'r1', 'text', page, 3); } });
  t.after(() => file.restore()); file.render(); await file.settle();
  assert.equal(pageForm(file).props.noValidate, true);
  for (const [wrong, page, read] of [['', '1', 1], [0, '1', 2], [99, '3', 3], ['', '3', 3]]) {
    jump(file, wrong); await file.settle();
    assert.deepEqual([find(file, node => node.type === 'input').props.value, reads.length], [page, read], `"${wrong}"`);
  }
  assert.deepEqual(reads.slice(1), [0, 2]);
});

test('folder popup follows nextOffset, keeps the first page on failure and appends each path once', async t => {
  const target = { kind: 'folder', projectId: 'p', path: '' }, calls = [], next = deferred();
  const files = Array.from({ length: 215 }, (_, i) => ({ kind: 'file', name: `file-${i}.txt`, path: `file-${i}.txt` }));
  const page = (entries, nextOffset) => ({ ok: true, value: { path: '', entries, total: files.length, nextOffset } });
  const ui = component('FilePopup.tsx', 'FilePopup', { target }, {
    async listDirectory(id, path, offset = 0) {
      calls.push([id, path, offset]);
      if (!offset) return page(files.slice(0, 200), 200);
      return calls.length === 2 ? next.promise : page(files.slice(199), null);
    },
  });
  const paths = () => elements(ui.tree).filter(node => node.props?.role === 'listitem').map(node => node.props.title);
  t.after(() => ui.restore()); ui.render(); await ui.settle();
  assert.equal(paths().length, 200);
  const more = button(ui, '加载更多');
  more.props.onClick(); more.props.onClick(); ui.render();
  assert.deepEqual(calls, [['p', '', 0], ['p', '', 200]]);
  next.resolve({ ok: false, error: 'denied' }); await ui.settle();
  assert.match(text(ui), /denied/); assert.equal(paths().length, 200);
  button(ui, '加载更多').props.onClick(); await ui.settle();
  assert.deepEqual(paths(), files.map(file => file.path)); assert.equal(button(ui, '加载更多'), undefined);
});

test('folder popup discards a pending continuation after entering another folder', async t => {
  const target = { kind: 'folder', projectId: 'p', path: '' }, next = deferred();
  const page = (path, name, nextOffset = null) => ({ ok: true, value: { path, entries: [{ kind: 'file', name, path: path ? path + '/' + name : name }], total: path ? 1 : 2, nextOffset } });
  const ui = component('FilePopup.tsx', 'FilePopup', { target }, { listDirectory: async (_, path, offset) => offset ? next.promise : page(path, 'first', path ? null : 1) });
  t.after(() => ui.restore()); ui.render(); await ui.settle();
  button(ui, '加载更多').props.onClick(); ui.render(); ui.update({ target: { ...target, path: 'other' } }); await ui.settle();
  next.resolve(page('', 'late')); await ui.settle();
  const entries = elements(ui.tree).filter(node => node.props?.role === 'listitem' && node.props.title);
  assert.deepEqual(entries.map(node => node.props.title), ['other/first']);
});

test('closing, opening or following another link invalidates old popup destinations and errors', async t => {
  const pending = [], errors = [], popup = popupModule({});
  stubGlobals(t, { window: { agentrix: { openLink() { const request = deferred(); pending.push(request); return request.promise; } } } });
  const open = () => popup.openLinkInPopup('p', 'old.md', error => errors.push(error));
  const file = path => ({ kind: 'file', projectId: 'p', path });
  popup.showPopup(file('A.md'));
  const old = open(); popup.closePopup(); popup.showPopup(file('B.md'));
  pending[0].resolve({ ok: true, value: file('old.md') }); await old;
  assert.deepEqual(popup.usePopup(), file('B.md'));
  const first = open(), second = open(), third = open();
  pending[1].resolve({ ok: false, error: 'late' }); pending[2].reject(new Error('late')); pending[3].resolve({ ok: false, error: 'current' });
  await Promise.all([first, second, third]); assert.deepEqual(errors, ['current']);
  const closed = open(); popup.closePopup(); pending[4].resolve({ ok: true, value: file('old.md') }); await closed;
  assert.equal(popup.usePopup(), null);
  const replaced = open(); popup.showPopup(file('C.md')); pending[5].resolve({ ok: false, error: 'obsolete' }); await replaced;
  assert.deepEqual(errors, ['current']);
});

test('Markdown pages keep link behavior and release each preview exactly once on switch and close', async t => {
  const ui = popup(); t.after(() => ui.restore()); ui.render();
  ui.reads[0].resolve(preview('# First', 'r1', 'markdown', 0, 3, 'md0')); await ui.settle();
  let markdown = find(ui, node => node.type?.name === 'Markdown');
  assert.equal(markdown.props.content, '# First');
  markdown.props.onOpenLink('linked.txt'); await ui.settle();
  assert.deepEqual(ui.links, [['p', 'linked.txt']]);
  assert.deepEqual(ui.navigation, [{ kind: 'file', projectId: 'p', path: 'linked.txt' }]);
  button(ui, '下一页').props.onClick(); ui.render(); assert.deepEqual(ui.closed, ['md0']);
  assert.deepEqual(ui.reads[1].args, ['p', 'large.md', 1]);
  ui.reads[1].resolve(preview('# Second', 'r1', 'markdown', 1, 3, 'md1')); await ui.settle();
  markdown = find(ui, node => node.type?.name === 'Markdown'); assert.equal(markdown.props.content, '# Second');
  assert.match(markdown.props.baseUrl, /md1/);
  ui.dispose(); assert.deepEqual(ui.closed, ['md0', 'md1']);
});

test('popup ignores stale page/target results, resets targets to page one and cleans late resources', async t => {
  const ui = popup(); t.after(() => ui.restore()); ui.render();
  ui.reads[0].resolve(preview('first', 'r1', 'markdown', 0, 4, 'first')); await ui.settle();
  jump(ui, 3); assert.equal(ui.reads[1].args[2], 2);
  ui.update({ target: { kind: 'file', projectId: 'other', path: 'other.txt' } });
  assert.deepEqual(ui.reads[2].args, ['other', 'other.txt', 0]); assert.equal(pageForm(ui), undefined);
  ui.reads[2].resolve(preview('other file', 'r1', 'text', 0, 2)); await ui.settle();
  ui.reads[1].resolve(preview('stale third', 'r1', 'markdown', 2, 4, 'stale-third')); await ui.settle();
  assert.equal(find(ui, node => node.type?.name === 'TextContent').props.content, 'other file');
  assert.equal(find(ui, node => node.type === 'input').props.value, '1');
  assert.deepEqual(ui.closed, ['first', 'stale-third']);
  jump(ui, 2); ui.dispose();
  ui.reads[3].resolve(preview('late second', 'r1', 'markdown', 1, 2, 'late-second')); await ui.settle();
  assert.deepEqual(ui.closed, ['first', 'stale-third', 'late-second']);
});

test('single-page and HTML popups keep their handling, Escape closes without bubbling', async t => {
  const ui = popup(); t.after(() => ui.restore()); ui.render();
  ui.reads[0].resolve(preview('<p>hello</p>', 'r1', 'html', 0, 5, 'html')); await ui.settle();
  assert.equal(pageForm(ui), undefined);
  const { src, sandbox } = find(ui, node => node.type === 'iframe').props;
  assert.match(src, /html/);
  assert.equal(sandbox, 'allow-scripts');
  ui.update({ target: { kind: 'file', projectId: 'p', path: 'short.txt' } });
  ui.reads[1].resolve(preview('short')); await ui.settle(); assert.equal(pageForm(ui), undefined);
  let prevented = false, stopped = false;
  ui.event('keydown', { key: 'Escape', preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
  assert.equal(prevented, true); assert.equal(stopped, true); assert.deepEqual(ui.closes, [true]);
  assert.deepEqual(ui.closed, ['html']);
});

test('popup page responses can finish out of order without replacing the selected page', async t => {
  const ui = popup(); t.after(() => ui.restore()); ui.render();
  ui.reads[0].resolve(preview('first', 'r1', 'markdown', 0, 4, 'first')); await ui.settle();
  jump(ui, 2); jump(ui, 4);
  assert.deepEqual(ui.reads.slice(1).map(read => read.args[2]), [1, 3]);
  ui.reads[2].resolve(preview('fourth', 'r1', 'markdown', 3, 4, 'fourth')); await ui.settle();
  ui.reads[1].resolve(preview('stale second', 'r1', 'markdown', 1, 4, 'second')); await ui.settle();
  assert.equal(find(ui, node => node.type?.name === 'Markdown').props.content, 'fourth');
  assert.equal(find(ui, node => node.type === 'input').props.value, '4');
  assert.deepEqual(ui.closed, ['first', 'second']); ui.dispose();
  assert.deepEqual(ui.closed, ['first', 'second', 'fourth']);
});

test('popup releases once when a target switches between read and render continuations', async t => {
  const ui = popup(); t.after(() => ui.restore()); ui.render();
  ui.reads[0].resolve(preview('old', 'r1', 'markdown', 0, 4, 'between-continuations'));
  await Promise.resolve();
  ui.update({ target: { kind: 'file', projectId: 'p', path: 'new.txt' } });
  await ui.settle(); assert.deepEqual(ui.closed, ['between-continuations']);
  ui.reads[1].resolve(preview('new')); await ui.settle(); ui.dispose();
  assert.deepEqual(ui.closed, ['between-continuations']);
});

test('refresh prevents entering Markdown and HTML editors until the new text arrives', async () => {
  for (const [kind, label] of [['markdown', '编辑'], ['html', '源码']]) {
    const pending = deferred();
    let reads = 0;
    const ui = editor(false, { readFile: async () => reads++ ? pending.promise : preview('old', 'r1', kind) });
    try {
      ui.update({ filePath: kind === 'markdown' ? 'test.md' : 'test.html' }); await ui.settle();
      button(ui, '刷新文件').props.onClick(); await ui.settle();
      assert.equal(button(ui, label).props.disabled, true);
      assert.ok(elements(ui.tree).every(node => node.type !== 'textarea' || node.props.readOnly), 'no editor takes input');
      assert.equal(!!textarea(ui), kind === 'markdown', 'an open editor stays, and none opens');
      pending.resolve(preview('new', 'r2', kind)); await ui.settle();
      assert.equal(button(ui, label).props.disabled, false);
      if (kind === 'markdown') assert.deepEqual([textarea(ui).props.value, textarea(ui).props.readOnly], ['new', false]);
    } finally { ui.restore(); }
  }
});

// The first read answers with `first`; every later one waits in `reads`. The textarea is bound as the browser holds it: a new value sends the caret to its end.
async function refreshing(t, first, answer = 'cancel') {
  const reads = [];
  const ui = editor(false, {
    readFile: () => { const pending = deferred(); reads.push(pending); return reads.length === 1 ? Promise.resolve(preview(first)) : pending.promise; },
    confirmEditorClose: async () => { ui.confirms.push(true); return { ok: true, value: answer }; },
  });
  t.after(() => ui.restore()); ui.render(); await ui.settle();
  let shown = first;
  const node = { scrollTop: 0, scrollLeft: 0, selectionStart: 0, selectionEnd: 0, selectionDirection: 'none',
    get value() {
      const next = textarea(ui)?.props.value ?? shown;
      if (next !== shown) { shown = next; this.selectionStart = this.selectionEnd = next.length; this.scrollTop = this.scrollLeft = 0; }
      return next;
    },
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; } };
  textarea(ui).props.ref.current = node;
  const at = (start, end, top) => Object.assign(node, { selectionStart: start, selectionEnd: end, scrollTop: top, scrollLeft: 3 });
  const place = () => [node.value, node.selectionStart, node.selectionEnd, node.scrollTop, node.scrollLeft];
  const refresh = async () => { button(ui, '刷新文件').props.onClick(); await ui.settle(); };
  return { ui, reads, at, place, refresh };
}

test('a refresh keeps the editor, read-only until the new text is in, at its line, column and scroll', async t => {
  const { ui, reads, at, place, refresh } = await refreshing(t, 'one\ntwo\nthree');
  at(5, 10, 40); await refresh();
  assert.deepEqual([textarea(ui).props.readOnly, textarea(ui).props.disabled, textarea(ui).props.value], [true, false, 'one\ntwo\nthree']);
  assert.ok(text(ui).includes('正在读取文件…'));
  textarea(ui).props.onKeyDown({ key: 'Enter' });
  reads[1].resolve(preview('one longer\ntwo\nthree', 'r2')); await ui.settle();
  assert.equal(textarea(ui).props.readOnly, false);
  assert.deepEqual(place(), ['one longer\ntwo\nthree', 12, 17, 40, 3]);
  await refresh(); reads[2].resolve(preview('one\nt', 'r3')); await ui.settle();
  assert.deepEqual(place(), ['one\nt', 5, 5, 40, 3], 'a shorter text: the nearest place there is');
});

test('the page before stays, read-only, until the next is in, which opens at its top; a refresh after it keeps its place again', async t => {
  const reads = [], ui = editor(false, { readFile: () => { const pending = deferred(); reads.push(pending); return pending.promise; } });
  t.after(() => ui.restore()); ui.render(); reads[0].resolve(preview('first', 'r1', 'text', 0, 3)); await ui.settle();
  const node = textarea(ui).props.ref.current = { value: 'first', selectionStart: 3, selectionEnd: 3, scrollTop: 40, scrollLeft: 0, asked: 0, setSelectionRange() { this.asked++; } };
  const sheet = () => find(ui, element => element.type?.name === 'CodeEditor').key, before = sheet();
  button(ui, '下一页').props.onClick(); await ui.settle();
  assert.deepEqual([textarea(ui).props.value, textarea(ui).props.readOnly, button(ui, '下一页').props.disabled], ['first', true, true]);
  reads[1].resolve(preview('second', 'r1', 'text', 1, 3)); await ui.settle();
  assert.deepEqual([textarea(ui).props.value, textarea(ui).props.readOnly, node.asked], ['second', false, 0], 'the caret and scroll of the page before are not carried over');
  assert.notEqual(sheet(), before, 'another editor, at its top');
  const second = sheet(); button(ui, '刷新文件').props.onClick(); await ui.settle();
  reads[2].resolve(preview('second, longer', 'r2', 'text', 1, 3)); await ui.settle();
  assert.deepEqual([sheet(), node.asked], [second, 1]);
});

test('a refresh with unsaved edits asks first, and cancel reads nothing and keeps them', async t => {
  const kept = await refreshing(t, 'one\ntwo');
  kept.ui.edit('one\ntwo!'); await kept.refresh();
  assert.deepEqual([kept.reads.length, textarea(kept.ui).props.value, textarea(kept.ui).props.readOnly], [1, 'one\ntwo!', false]);
});

test('a refresh that discards unsaved edits shows the saved text until the new one is in', async t => {
  const { ui, reads, at, place, refresh } = await refreshing(t, 'one\ntwo', 'discard');
  ui.edit('one\ntwo!'); place(); at(5, 5, 20); await refresh();
  assert.equal(textarea(ui).props.readOnly, true); assert.equal(ui.dirties.at(-1), false);
  assert.deepEqual(place(), ['one\ntwo', 5, 5, 20, 3]);
  reads[1].resolve(preview('ONE\nTWO', 'r2')); await ui.settle();
  assert.deepEqual(place(), ['ONE\nTWO', 5, 5, 20, 3]); assert.equal(ui.saves.length, 0);
});

test('a refresh that fails shows why with a retry and no editor, and the retry opens it again', async t => {
  for (const fail of [read => read.resolve({ ok: false, error: 'SSH connection lost' }), read => read.reject(new Error('SSH connection lost'))]) {
    const { ui, reads, refresh } = await refreshing(t, 'old');
    await refresh(); fail(reads[1]); await ui.settle();
    assert.equal(textarea(ui), undefined); assert.ok(text(ui).includes('SSH connection lost'));
    assert.equal(ui.dirties.at(-1), false, 'nothing counts as unsaved');
    button(ui, '重试').props.onClick(); await ui.settle();
    reads[2].resolve(preview('new', 'r2')); await ui.settle();
    assert.deepEqual([textarea(ui).props.value, textarea(ui).props.readOnly], ['new', false]);
    ui.restore();
  }
});

test('another file opened during a refresh shows only its own text, and the late read of the old one is dropped', async t => {
  const { ui, reads, refresh } = await refreshing(t, 'old');
  await refresh(); assert.equal(await ui.guard(), true, 'nothing asks before leaving');
  textarea(ui).props.ref.current = null; ui.update({ filePath: 'other.txt' }); await ui.settle();
  assert.equal(textarea(ui), undefined, 'the old text does not stand under the new name');
  reads[2].resolve(preview('other')); await ui.settle();
  reads[1].resolve(preview('late', 'r2', 'markdown', 0, 1, 'late-read')); await ui.settle();
  assert.deepEqual([textarea(ui).props.value, textarea(ui).props.readOnly], ['other', false]);
  assert.deepEqual(ui.closed, ['late-read']); assert.equal(ui.dirties.at(-1), false);
});

test('inline HTML preview isolates the frame and the unsaved editor describes Command-S on Mac', async t => {
  const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  stubGlobals(t, { requestAnimationFrame: () => 0 });
  const inline = editor(false, { readFile: async () => preview('<p>preview</p>', 'r1', 'html') });
  t.after(() => inline.restore());
  inline.update({ filePath: 'test.html' }); await inline.settle();
  assert.equal(find(inline, node => node.type === 'iframe').props.sandbox, 'allow-scripts');
  button(inline, '源码').props.onClick(); await inline.settle();
  inline.edit('new draft');
  assert.ok(text(inline).includes('未保存，⌘S 保存'));
});

test('Markdown removes remote image sources before putting preview markup into the document', () => {
  const load = rendererLoader({ dompurify: () => ({}), './markdown-emphasis': { markdownEmphasis: {} }, './i18n': { t: text => text } });
  const saved = global.window;
  global.window = {};
  try {
    const { deferMarkdownImages } = load('src/features/files/MarkdownPreview.tsx');
    const image = (src, mdImage) => ({ src, dataset: { mdImage }, getAttribute(attr) { return this[attr]; },
      removeAttribute(attr) { if (attr === 'data-md-image') delete this.dataset.mdImage; else delete this[attr]; } });
    const images = [image('https://example.test/remote.png'), image('relative.png', 'https://example.test/injected.png'), image('data:image/png;base64,AAAA')];
    deferMarkdownImages({ querySelectorAll: () => images });
    assert.deepEqual(images.map(({ src, dataset }) => [src, dataset.mdImage]), [
      [undefined, 'https://example.test/remote.png'], ['relative.png', undefined], ['data:image/png;base64,AAAA', undefined],
    ]);
  } finally { if (saved === undefined) delete global.window; else global.window = saved; }
});

test('typing during a save that answers with a re-cut page follows onto it, or is refused when its text moved away', async t => {
  const ui = editor(); t.after(() => ui.restore()); ui.render(); await ui.settle();
  ui.edit('riginal'); ui.tick(); ui.edit('riginalX');
  // The host answers with its fixed page: the deleted byte pulled "+" in from the next page.
  ui.saves[0].resolve(preview('riginal+', 'r2')); await ui.settle();
  assert.deepEqual(ui.saves[1].args, ['p', 'test.txt', 0, 'r2', 'riginalX+']);
  assert.equal(textarea(ui).props.value, 'riginalX+');
  ui.saves[1].resolve(preview('riginalX+', 'r3')); await ui.settle();
  ui.edit('riginalX+E'); ui.tick(); ui.edit('riginalX+EF');
  // Now "E" moved to the next page while "F" was typed after it: the draft is kept and never written over that page.
  ui.saves[2].resolve(preview('riginalX+', 'r4')); await ui.settle(); ui.tick(); await ui.settle();
  ui.save(); await ui.settle();
  assert.equal(ui.saves.length, 3, 'no later save writes this draft'); assert.equal(textarea(ui).props.value, 'riginalX+EF');
  assert.match(text(ui), /位置变了/); assert.equal(ui.dirties.at(-1), true);
});

test('text files keep refresh and copy while editing; refresh asks first when unsaved, and a save conflict offers it', async t => {
  const reads = [], copies = [];
  let answer = 'cancel';
  const ui = editor(false, {
    readFile: async (...args) => { reads.push(args); return preview(`v${reads.length}`); },
    copy: async value => { copies.push(value); return { ok: true }; },
    confirmEditorClose: async () => { ui.confirms.push(true); return { ok: true, value: answer }; },
  });
  t.after(() => ui.restore()); ui.render(); await ui.settle();
  assert.ok(textarea(ui), 'text opens in the editor');
  ui.edit('draft'); await button(ui, '复制文件内容').props.onClick(); assert.deepEqual(copies, ['draft']);
  button(ui, '刷新文件').props.onClick(); await ui.settle();
  assert.equal(ui.confirms.length, 1); assert.equal(reads.length, 1); assert.equal(textarea(ui).props.value, 'draft');
  ui.save(); ui.saves[0].resolve({ ok: false, error: '文件已被其他程序修改，请刷新后重新编辑，避免覆盖新内容。' }); await ui.settle();
  assert.equal(textarea(ui).props.value, 'draft'); assert.equal(ui.dirties.at(-1), true);
  const beside = find(ui, node => node.type === 'button' && node.props.className === 'text-button' && node.props.children === '刷新文件');
  answer = 'discard'; beside.props.onClick(); await ui.settle();
  assert.equal(ui.confirms.length, 2); assert.equal(reads.length, 2); assert.equal(textarea(ui).props.value, 'v2');
});

// Keys and input-method commits that land between two steps of a refresh, a page change or a save, before the screen is drawn again.
// `type` reports whether the text was taken: if not, the editor still shows what it did.
async function gap(autoSave, answer = 'cancel') {
  const reads = [];
  const ui = editor(autoSave, {
    readFile: (...args) => { const pending = deferred(); reads.push({ ...pending, args }); return pending.promise; },
    confirmEditorClose: async () => { ui.confirms.push(true); return { ok: true, value: answer }; },
  });
  ui.render(); reads[0].resolve(preview('original', 'r1', 'text', 0, 2)); await ui.settle();
  const steps = async count => { for (let i = 0; i < count; i++) await Promise.resolve(); };
  const type = value => { textarea(ui).props.onChange({ target: { value } }); ui.render(); return textarea(ui)?.props.value === value; };
  return { ui, reads, steps, type };
}

test('text typed after a refresh or page change was asked for is asked about, or not taken at all', async () => {
  for (const label of ['刷新文件', '下一页']) {
    const outcomes = new Set();
    for (let count = 0; count < 6; count++) {
      const { ui, reads, steps, type } = await gap(false);
      try {
        const node = textarea(ui).props.ref.current = { value: 'original', readOnly: false, setSelectionRange() {} };
        button(ui, label).props.onClick(); if (count) await steps(count);
        const taken = type('originalX'); outcomes.add(taken); await ui.settle();
        assert.deepEqual([ui.confirms.length, reads.length], taken ? [1, 1] : [0, 2], `${label} after ${count} steps`);
        if (taken) assert.equal(textarea(ui).props.value, 'originalX');
        else assert.equal(node.readOnly, true, 'the box refuses keys before React draws it so');
      } finally { ui.restore(); }
    }
    assert.deepEqual(outcomes, new Set([true, false]), 'both sides of the lock were tried');
  }
});

test('text typed as an automatic save or a retried conflict ends is written before the refresh reads, or not taken', async () => {
  for (const conflict of [false, true]) for (let count = 0; count < 9; count++) {
    const { ui, reads, steps, type } = await gap(true);
    try {
      type('A');
      if (conflict) { ui.save(); ui.saves[0].resolve({ ok: false, error: 'changed on disk' }); await ui.settle(); }
      button(ui, '刷新文件').props.onClick(); await ui.settle();
      ui.saves.at(-1).resolve(preview('A', 'r2', 'text', 0, 2)); if (count) await steps(count);
      const before = ui.saves.length, taken = type('AB'); await ui.settle();
      assert.equal(ui.saves.length, before + (taken ? 1 : 0), `conflict ${conflict} after ${count} steps`);
      if (taken) {
        assert.deepEqual([ui.saves.at(-1).args.slice(-2), reads.length], [['r2', 'AB'], 1]);
        ui.saves.at(-1).resolve(preview('AB', 'r3', 'text', 0, 2)); await ui.settle();
      }
      assert.deepEqual([reads.length, textarea(ui).props.value], [2, taken ? 'AB' : 'A']);
    } finally { ui.restore(); }
  }
});

test('Ctrl+S or "save" on text typed as a refresh starts writes it first, and a failed write keeps the text and its message', async () => {
  for (const key of [true, false]) {
    const { ui, reads, type } = await gap(false, 'save');
    try {
      button(ui, '刷新文件').props.onClick(); assert.equal(type('mine'), true);
      if (key) ui.save();
      await ui.settle();
      assert.deepEqual([ui.saves.length, ui.confirms.length, reads.length], [1, key ? 0 : 1, 1]);
      ui.saves[0].resolve({ ok: false, error: 'disk full' }); await ui.settle();
      assert.deepEqual([textarea(ui).props.value, reads.length], ['mine', 1]); assert.match(text(ui), /disk full/);
      const leaving = ui.guard(); await ui.settle();
      ui.saves[1].resolve(preview('mine', 'r2')); assert.equal(await leaving, true);
      assert.equal(ui.saves[1].args.at(-1), 'mine');
    } finally { ui.restore(); }
  }
});

test('Ctrl+S on text typed as another save ends starts its own write', async () => {
  for (let count = 0; count < 6; count++) {
    const { ui, steps, type } = await gap(false);
    try {
      type('A'); ui.save(); ui.saves[0].resolve(preview('A', 'r2')); if (count) await steps(count);
      assert.equal(type('AB'), true); ui.save(); await ui.settle();
      assert.deepEqual(ui.saves.at(-1).args.slice(-2), ['r2', 'AB'], `after ${count} steps`);
      assert.doesNotMatch(text(ui), /已保存/); assert.equal(ui.dirties.at(-1), true);
    } finally { ui.restore(); }
  }
});

test('going back to the earlier text before a finished save is drawn still counts as unsaved', async t => {
  const { ui, reads, steps, type } = await gap(true); t.after(() => ui.restore());
  type('A'); button(ui, '刷新文件').props.onClick();
  ui.saves[0].resolve(preview('A', 'r2')); await steps(1);
  assert.equal(type('original'), true); await ui.settle();
  assert.deepEqual([ui.saves[1]?.args.slice(-2), reads.length], [['r2', 'original'], 1]);
});

test('a save that answers with a re-cut page keeps the caret and scroll, and a key pressed at any step of it lands where it was typed', async t => {
  const { ui, at, place } = await refreshing(t, 'one\ntwo');
  ui.edit('one\nwo'); ui.save(); place(); at(4, 4, 20);
  ui.saves[0].resolve(preview('one\nwo+', 'r2')); await ui.settle();
  assert.deepEqual(place(), ['one\nwo+', 4, 4, 20, 3]);
  const boxes = new Set();
  for (let count = 0; count < 6; count++) {
    const { ui: late, steps } = await gap(true);
    try {
      late.edit('X_Y'); late.tick(); late.saves[0].resolve(preview('X_Y+', 'r2')); if (count) await steps(count);
      const box = textarea(late).props.value; boxes.add(box);
      textarea(late).props.onChange({ target: { value: box.replace('Y', 'YZ') } }); await late.settle(); late.tick(); await late.settle();
      assert.deepEqual([textarea(late).props.value, late.saves[1].args.slice(-2)], ['X_YZ+', ['r2', 'X_YZ+']], `after ${count} steps`);
    } finally { late.restore(); }
  }
  assert.deepEqual(boxes, new Set(['X_Y', 'X_Y+']), 'both sides of the answer were tried');
});

test('a caret in replaced text is never put inside an emoji', async t => {
  const { ui, reads, at, place, refresh } = await refreshing(t, 'abcd');
  at(2, 2, 0); await refresh(); reads[1].resolve(preview('x😀y', 'r2')); await ui.settle();
  assert.deepEqual(place().slice(0, 3), ['x😀y', 1, 1]);
});

// Auto save fails, the question opens, its own window blur starts a second write, and the owner picks "don't save" while that one runs.
async function discarding(t, overrides = {}) {
  const ui = editor(true, { confirmEditorClose: async () => { ui.confirms.push(true); ui.event('blur'); return { ok: true, value: 'discard' }; }, ...overrides });
  t.after(() => ui.restore()); ui.render(); await ui.settle(); ui.edit('mine');
  const refused = async () => { ui.saves[0].resolve({ ok: false, error: 'transient' }); await ui.settle(); };
  return { ui, refused };
}

test('"don\'t save" leaves at once however the write under way ends, and writes nothing more', async t => {
  const ends = [null, save => save.resolve(preview('mine', 'r2', 'markdown', 0, 1, 'late')), save => save.resolve(preview('other program', 'r3')),
    save => save.resolve({ ok: false, error: 'disk full' }), save => save.reject(new Error('disk full'))];
  for (const end of ends) {
    const { ui, refused } = await discarding(t);
    let left; void ui.guard().then(value => { left = value; }); await refused();
    assert.deepEqual([left, ui.confirms.length, ui.saves.length], [true, 1, 2], 'the second write has not answered yet');
    assert.deepEqual([textarea(ui).props.value, textarea(ui).props.disabled, ui.dirties.at(-1)], ['original', false, false]);
    ui.event('beforeunload', { preventDefault() { assert.fail('the window may close'); } });
    end?.(ui.saves[1]); await ui.settle(); ui.tick(); ui.event('blur');
    assert.deepEqual([ui.saves.length, textarea(ui).props.value, ui.dirties.at(-1)], [2, 'original', false]);
    assert.doesNotMatch(text(ui), /disk full|已自动保存/); assert.deepEqual(ui.closed, end === ends[1] ? ['late'] : []);
    ui.restore();
  }
});

test('after "don\'t save", the late answer of the old write changes neither a refreshed text nor a newer write', async t => {
  const reads = [];
  const { ui, refused } = await discarding(t, { readFile: async () => { reads.push(true); return preview('original', `r${reads.length}`); } });
  button(ui, '刷新文件').props.onClick(); await refused();
  assert.deepEqual([reads.length, textarea(ui).props.value], [2, 'original'], 'the refresh did not wait');
  ui.edit('next'); ui.tick();
  assert.deepEqual(ui.saves[2].args.slice(-2), ['r2', 'next']);
  ui.saves[1].resolve(preview('mine', 'r9')); await ui.settle();
  assert.deepEqual([textarea(ui).props.value, ui.dirties.at(-1), ui.saves.length], ['next', true, 3]);
  const leaving = ui.guard(); ui.edit('next!'); ui.saves[2].resolve(preview('next', 'r3')); await ui.settle();
  assert.deepEqual(ui.saves[3].args.slice(-2), ['r3', 'next!']);
  ui.saves[3].resolve(preview('next!', 'r4')); assert.equal(await leaving, true);
});

test('"don\'t save" and typing on in the same open text: the old write\'s answer does not end or feed the new one', async t => {
  const { ui, refused } = await discarding(t);
  const leaving = ui.guard(); await refused(); assert.equal(await leaving, true);
  ui.edit('next'); ui.tick();
  assert.deepEqual(ui.saves[2].args.slice(-2), ['r1', 'next'], 'the revision it was read at, so a changed file is refused');
  ui.saves[1].resolve(preview('mine', 'r2')); await ui.settle(); ui.save();
  assert.deepEqual([ui.saves.length, textarea(ui).props.value, textarea(ui).props.disabled], [3, 'next', true]);
  ui.saves[2].resolve({ ok: false, error: 'changed on disk' }); await ui.settle();
  assert.deepEqual([textarea(ui).props.value, textarea(ui).props.disabled], ['next', false]); assert.match(text(ui), /changed on disk/);
});

test('"don\'t save" keeps what another program put into the file on disk', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-discard-')), file = path.join(dir, 'test.txt'), project = { id: 'p', path: dir };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); fs.writeFileSync(file, 'original');
  const first = await readProjectFile(project, 'test.txt', 0), written = [], under = deferred(), answered = deferred();
  const { ui } = await discarding(t, { readFile: async () => ({ ok: true, value: first }), saveFile: async (_, name, page, revision, content) => {
    written.push(content);
    if (written.length === 1) return { ok: false, error: 'transient' };
    await under.promise; fs.writeFileSync(file, `${content}\nother program`);
    const value = await readProjectFile(project, name, { byteStart: 0 }); answered.resolve();
    return { ok: true, value };
  } });
  assert.equal(await ui.guard(), true); assert.equal(fs.readFileSync(file, 'utf8'), 'original', 'left before the write ended');
  under.resolve(); await answered.promise; await ui.settle(); ui.tick(); await ui.settle();
  assert.deepEqual([written, fs.readFileSync(file, 'utf8')], [['mine', 'mine'], 'mine\nother program']);
});

test('a file another program made binary right after a save is reported as changed, not saved, and the text stays', async t => {
  const answers = [{ kind: 'unsupported', reason: 'binary', name: 'test.txt', path: 'test.txt', size: 4, modifiedAt: 2, revision: 'r3' },
    { kind: 'image', url: 'project-preview://late/x', previewId: 'late', name: 'test.txt', path: 'test.txt', size: 4, modifiedAt: 2, revision: 'r3' }];
  for (const value of answers) for (const autoSave of [false, true]) {
    const ui = editor(autoSave); t.after(() => ui.restore()); ui.render(); await ui.settle();
    ui.edit('mine'); if (autoSave) ui.tick(); else ui.save();
    ui.saves[0].resolve({ ok: true, value }); await ui.settle();
    assert.match(text(ui), /文件已被其他程序修改/); assert.doesNotMatch(text(ui), /已保存|已自动保存/);
    assert.deepEqual([textarea(ui).props.value, textarea(ui).props.disabled, ui.dirties.at(-1), ui.saves.length], ['mine', false, true, 1]);
    assert.deepEqual(ui.closed, value.previewId ? ['late'] : []);
    ui.save(); assert.deepEqual(ui.saves[1].args.slice(-2), ['r1', 'mine'], 'the old revision: the file is not written over');
    ui.restore();
  }
});

// The events of an input method, in the order the browser sends them.
const compose = {
  start: ui => { textarea(ui).props.onCompositionStart(); ui.render(); },
  end: (ui, value) => { ui.edit(value); textarea(ui).props.onCompositionEnd({ currentTarget: { value } }); },
};

test('"don\'t save" has drawn the saved text by the time it answers, so the next key falls on that and can be saved', async t => {
  for (const original of ['original', 'abc😀', '', 'a\nb\nc']) {
    const ui = editor(false, { readFile: async () => preview(original), confirmEditorClose: async () => ({ ok: true, value: 'discard' }) });
    t.after(() => ui.restore()); ui.render(); await ui.settle(); ui.edit('mine');
    let box; await ui.guard().then(() => { box = textarea(ui).props.value; });
    assert.equal(box, original, 'no moment is left in which the old text takes a key');
    ui.edit(`${box}!`); ui.save(); assert.deepEqual(ui.saves[0].args.slice(-2), ['r1', `${original}!`]); ui.restore();
  }
});

test('while an input method composes nothing is written and the box is left alone; Ctrl+S and auto save write once it ends', async t => {
  for (const autoSave of [true, false]) {
    const ui = editor(autoSave); t.after(() => ui.restore()); ui.render(); await ui.settle();
    ui.edit('A'); compose.start(ui); ui.edit('Ani');
    if (autoSave) { ui.tick(); ui.event('blur'); } else ui.save();
    await ui.settle();
    assert.deepEqual([ui.saves.length, textarea(ui).props.value, textarea(ui).props.disabled, ui.dirties.at(-1)], [0, 'Ani', false, true]);
    let left; void ui.guard().then(value => { left = value; }); await ui.settle(); assert.equal(left, undefined, 'leaving waits for the word');
    compose.end(ui, 'A你'); await ui.settle();
    assert.deepEqual(ui.saves.map(save => save.args.slice(-2)), [['r1', 'A你']]);
    ui.saves[0].resolve(preview('A你', 'r2')); await ui.settle(); assert.equal(left, true); ui.restore();
  }
});

test('a cancelled input method word leaves nothing for Ctrl+S to write', async t => {
  const ui = editor(false); t.after(() => ui.restore()); ui.render(); await ui.settle();
  compose.start(ui); ui.edit('originalni'); ui.save(); compose.end(ui, 'original'); await ui.settle();
  assert.deepEqual([ui.saves.length, ui.dirties.at(-1)], [0, false]);
});

test('a save answered while an input method composes is dealt with when it ends: followed, or kept as seen and not written', async t => {
  for (const [saved, value, follows] of [['1ab+', '1a你b', '1a你b+'], ['1', '1ab你', null]]) {
    const ui = editor(); t.after(() => ui.restore()); ui.render(); await ui.settle();
    ui.edit('1ab'); ui.tick(); compose.start(ui); ui.edit('1abni');
    ui.saves[0].resolve(preview(saved, 'r2')); await ui.settle(); ui.tick(); await ui.settle();
    assert.deepEqual([textarea(ui).props.value, ui.saves.length], ['1abni', 1]);
    compose.end(ui, value); await ui.settle();
    assert.equal(textarea(ui).props.value, follows ?? value); assert.equal(ui.dirties.at(-1), true);
    if (follows) assert.deepEqual(ui.saves[1].args.slice(-2), ['r2', follows]);
    else { ui.save(); await ui.settle(); assert.equal(ui.saves.length, 1); assert.match(text(ui), /位置变了/); }
    ui.restore();
  }
});

test('"don\'t save" while an input method composes leaves at once; its word then joins the saved text, or stays as seen and is not written', async t => {
  for (const [value, box, dirty] of [['original mine', 'original', false], ['ori你ginal mine', 'ori你ginal', true], ['original mine你', 'original mine你', true]]) {
    const ui = editor(false, { confirmEditorClose: async () => { compose.start(ui); ui.edit('original mineni'); return { ok: true, value: 'discard' }; } });
    t.after(() => ui.restore()); ui.render(); await ui.settle(); ui.edit('original mine');
    assert.equal(await ui.guard(), true); assert.equal(textarea(ui).props.value, 'original mineni', 'the box is not written to');
    ui.event('beforeunload', { preventDefault() { assert.fail('the window may close'); } });
    compose.end(ui, value); await ui.settle();
    assert.deepEqual([textarea(ui).props.value, ui.dirties.at(-1), ui.saves.length], [box, dirty, 0]);
    assert.equal(text(ui).includes('位置变了'), box.includes('mine'));
    ui.save(); await ui.settle(); assert.deepEqual(ui.saves.map(save => save.args.at(-1)), box === 'ori你ginal' ? [box] : []); ui.restore();
  }
});

test('a file closed in the middle of a word ends every wait for it and writes nothing', async t => {
  const ui = editor(); t.after(() => ui.restore()); ui.render(); await ui.settle();
  compose.start(ui); ui.edit('originalni'); const leaving = ui.guard(); ui.event('blur');
  ui.update({ filePath: 'other.txt' }); assert.equal(await leaving, false); await ui.settle(); assert.equal(ui.saves.length, 0);
});

test('"don\'t save" that stays on the page clears the message of the failed save', async t => {
  const { ui, refused } = await discarding(t, { confirmEditorClose: async () => ({ ok: true, value: 'discard' }) });
  ui.tick(); await refused(); assert.match(text(ui), /transient/);
  const leaving = ui.guard(); ui.saves[1].resolve({ ok: false, error: 'transient' }); assert.equal(await leaving, true); await ui.settle();
  assert.doesNotMatch(text(ui), /transient/); assert.equal(textarea(ui).props.value, 'original');
});

// ---- a long Markdown document, put on the page in parts ----
const { Marked } = require('marked');
const { markdownEmphasis } = require('../src/shared/markdown-emphasis.ts');
const { fillParts, finishParts, markdownParts } = require('../src/features/files/markdown-preview-parts.ts');

const DOCUMENT = ['# 标题 *斜*', '', '先用 [说明][doc]、![图 *注*][pic] 和 **结果：**好，2*3*4。', '第二行', '    续行', '', '- [ ] 待办 `a`', '- [x] 完成', '  - 嵌套 [doc]', '', '- 松散', '',
  '  第二段', '', '1. 一', '2. 二', '', '| 列 *a* | 值 |', '|---|---:|', '| **b** | [doc] |', '', '> 引用 _x_', '懒惰续行', '>', '> - 列表', '', '```js', 'const a = `1`;', '```', '',
  '    缩进代码', '', '标题二', '===', '', '<div align="center">', '', '**居中** <kbd>K', '', '</div>', '', '<b>没闭合', '', '后文 <pre>原 *样*', '', '还在 *里面*</pre>', '', '---', '',
  '<!-- 注释', '', '里面 -->', '', '尾段 https://example.com/a_b_c', '', '[doc]: https://example.com/doc "题"', '[pic]: a.png', ''].join('\n');

test('a document in parts reads as marked makes it whole, whatever the size of the parts and with another document read beside it', () => {
  const whole = text => new Marked(markdownEmphasis, { async: false, gfm: true }).parse(text);
  for (const text of [DOCUMENT, DOCUMENT.replace(/\n/g, '\r\n'), `${DOCUMENT}\n`.repeat(3), '']) {
    for (const size of [1, 60, 1e9]) {
      const parts = markdownParts(text), other = markdownParts('[doc]\n\n[doc]: other');
      let html = '';
      do { html += parts.next(size); other.next(1); } while (!parts.done);
      assert.equal(html, whole(text));
    }
  }
});

// The page stood in: a part's markup is one node, a <div> left open swallows the mark put after it, and the clock lets each turn put one part.
class Stand {
  constructor(html = null) { this.html = html; }
  get nextSibling() { return this.owner[this.owner.indexOf(this) + 1] ?? null; }
  remove() { this.owner.splice(this.owner.indexOf(this), 1); this.owner = null; }
}
class Mark extends Stand { hasAttribute() { return true; } }
class Box {
  nodes = [];
  get firstChild() { return this.nodes[0] ?? null; }
  get lastChild() { return this.nodes.at(-1) ?? null; }
  hasChildNodes() { return this.nodes.length > 0; }
  append(node) { node.owner = this.nodes; this.nodes.push(node); }
  insertBefore(from, before) {
    const moved = from.nodes.splice(0); for (const node of moved) node.owner = this.nodes;
    this.nodes.splice(before ? this.nodes.indexOf(before) : this.nodes.length, 0, ...moved);
  }
}
class Template {
  content = new Box();
  set innerHTML(html) {
    const [part, after] = html.split('<i data-md-part-end></i>');
    this.content.nodes.length = 0; this.content.append(new Stand(part));
    if (after !== undefined && part.split('<div').length <= part.split('</div').length) this.content.append(new Mark());
  }
}
function partsPage(t) {
  let now = 0, turns = [], frames = [];
  stubGlobals(t, { setTimeout: (...turn) => { turns.push(turn); return turn; }, clearTimeout: turn => { turns = turns.filter(one => one !== turn); },
    requestAnimationFrame: run => { frames.push(run); return run; }, cancelAnimationFrame: run => { frames = frames.filter(one => one !== run); },
    Element: Mark, document: { createElement: () => new Template(), createComment: () => new Stand() } });
  t.mock.method(performance, 'now', () => now += 100);
  const article = new Box(), shown = [], errors = [];
  const turn = () => { for (const [run, , ...args] of turns.splice(0)) run(...args); };
  const frame = () => { for (const run of frames.splice(0)) run(); };
  return { article, errors, turn, frame, words: () => article.nodes.filter(node => node.html !== null).map(node => /段(\d+\w?)/.exec(node.html)?.[1] ?? node.html),
    fill: (content, clean = template => template.content.firstChild.html) => fillParts(article, shown, content, clean, () => errors.push('told')) };
}
// A part for each paragraph.
const paragraphs = (...names) => names.map(name => `段${name} ${'字'.repeat(6000)}`).join('\n\n');

test('the first part is there at once and each later turn adds the next; what needs the whole document waits for it, a bounded turn a frame', t => {
  const p = partsPage(t);
  p.fill(paragraphs(1, 2, 3, 4));
  assert.deepEqual(p.words(), ['1']);
  p.turn();
  assert.deepEqual(p.words(), ['1', '2']);
  const ran = [], ask = name => finishParts(p.article, () => ran.push([name, p.words().length]));
  assert.equal(ask('link'), true);
  assert.deepEqual(p.words(), ['1', '2'], 'the click or key itself puts nothing');
  p.turn();
  assert.deepEqual(p.words(), ['1', '2'], 'the slow turn gave way to the frames');
  p.frame();
  assert.deepEqual([p.words(), ran], [['1', '2', '3'], []]);
  ask('end'); p.frame();
  assert.deepEqual(p.words(), ['1', '2', '3', '4']);
  assert.deepEqual(ran, [['link', 4], ['end', 4]], 'each ran once, in order, with all of it there');
  p.turn(); p.frame();
  assert.equal(ask('late'), false, 'a whole document leaves the caller to act itself');
  assert.deepEqual([p.words().length, ran.length], [4, 2], 'nothing is put or run twice');
});

test('a jump asked for while the file changes is made in the new content, and an error drops it', t => {
  const p = partsPage(t), ran = [];
  p.fill(paragraphs(1, 2, 3))();
  const stop = p.fill(paragraphs(1, 2, 3));
  finishParts(p.article, () => ran.push(p.words().join())); stop(); p.frame();
  assert.deepEqual(ran, []);
  p.fill(paragraphs(1, '2b', '3b')); p.frame(); p.frame();
  assert.deepEqual(ran, ['1,2b,3b']);
  let cleaned = 0;
  p.fill(paragraphs(4, 5, 6), () => { if (cleaned++) throw new Error('no'); return 'ok'; });
  finishParts(p.article, () => ran.push('failed')); p.frame();
  p.fill(paragraphs(7, 8)); p.turn();
  assert.deepEqual([ran.length, p.errors], [1, ['told']]);
});

test('no part is added while the page is scrolled, until what is there below runs out or the scrolling stops', t => {
  const p = partsPage(t);
  Object.assign(p.article, { scrollTop: 0, scrollHeight: 5000, clientHeight: 500 });
  p.fill(paragraphs(1, 2, 3, 4));
  p.article.scrollTop = 100; p.turn();
  assert.deepEqual(p.words(), ['1']);
  p.turn();
  assert.deepEqual(p.words(), ['1', '2'], 'it stopped');
  p.article.scrollTop = 4000; p.turn();
  assert.deepEqual(p.words(), ['1', '2', '3'], 'the end of what is there is near');
});

test('new content takes the old one’s place part by part, an unchanged part keeps its nodes, and one stopped half way is taken over', t => {
  const p = partsPage(t);
  const finish = () => { finishParts(p.article, () => {}); for (let left = 4; left--;) p.frame(); };
  p.fill(paragraphs(1, 2, 3, 4)); finish();
  const [first] = p.article.nodes;
  const stop = p.fill(paragraphs(1, '2b', '3b', 4));
  p.turn();
  assert.deepEqual(p.words(), ['1', '2b', '3', '4']);
  assert.equal(p.article.nodes[0], first);
  stop(); p.turn();
  assert.deepEqual(p.words(), ['1', '2b', '3', '4'], 'a stopped one puts no more');
  p.fill(paragraphs(1, '2c')); finish();
  assert.deepEqual(p.words(), ['1', '2c']);
});

test('an element written as HTML and left open keeps what follows in its part, content put another way is replaced in one go, and an error is told once', t => {
  const p = partsPage(t);
  p.article.append(new Stand('short'));
  p.fill(`<div>\n\n${paragraphs(1, 2)}\n\n</div>\n\n${paragraphs(3, 4)}`);
  assert.equal(p.words().length, 2, 'what the div holds is one part, and all is there at once');
  assert.match(p.article.nodes[0].html, /<div>[^]*段1[^]*段2[^]*<\/div>/);
  let cleaned = 0;
  p.fill(paragraphs(5, 6, 7), () => { if (cleaned++) throw new Error('no'); return 'ok'; });
  p.turn(); p.turn();
  assert.deepEqual(p.errors, ['told']);
});
