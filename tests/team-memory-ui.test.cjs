const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const en = require('../electron/locales/en.json');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { sourceNodes } = require('./helpers/source-structure.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

// The owner's team memory panel (src/features/team-memory), rendered without a DOM as in seats-ui.test.cjs: the module's own
// files compile on hand-run hooks, every component below the tab is a plain function of its props, and the bridge is a fake
// that follows the IPC contract of electron/features/memory/ipc.cjs.
const DIR = path.join(__dirname, '../src/features/team-memory');
const icons = new Proxy({}, { get: (made, name) => made[name] ??= Object.assign(() => null, { icon: name }) });
const phrase = language => (text, values = {}) => (language === 'en' ? en[text] ?? text : text).replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);

function loadPanel(hooks, language) {
  const loaded = new Map();
  const compile = file => {
    if (loaded.has(file)) return loaded.get(file).exports;
    const filename = path.join(DIR, file), mod = new Module(filename, module);
    loaded.set(file, mod);
    mod.filename = filename; mod.paths = Module._nodeModulePaths(DIR);
    const original = mod.require.bind(mod);
    mod.require = name => {
      if (name === 'react') return { ...React, ...hooks };
      if (name === '@phosphor-icons/react') return icons;
      if (name === '../../shared/i18n') return { currentLanguage: () => language, t: phrase(language) };
      if (name === '../../shared/time') return { relativeTime: at => at ? 'at ' + at : '' };
      if (name === '../../shared/model-name') return require('../src/shared/model-name.ts');
      if (name.endsWith('.css')) return {};
      return name.startsWith('./') ? compile(['.ts', '.tsx'].map(ext => name.slice(2) + ext).find(item => fs.existsSync(path.join(DIR, item)))) : original(name);
    };
    const compilerOptions = { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 };
    mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions }).outputText, filename);
    return mod.exports;
  };
  return compile;
}

// ---- reading a rendered tree: every component is called with its props, an icon is a leaf named by its glyph ----
const childrenOf = node => typeof node.type === 'function' && !node.type.icon ? node.type(node.props) : node.props.children;
function walk(node, visit) {
  if (Array.isArray(node)) return node.forEach(child => walk(child, visit));
  if (!node || typeof node !== 'object' || !node.props) return;
  visit(node);
  walk(childrenOf(node), visit);
}
const textOf = node => typeof node === 'string' || typeof node === 'number' ? String(node)
  : Array.isArray(node) ? node.map(textOf).join('') : node?.props ? textOf(childrenOf(node)) : '';
function screen(tree) {
  const nodes = [];
  walk(tree, node => nodes.push(node));
  const all = (name, value) => nodes.filter(node => value === undefined ? node.props[name] !== undefined : node.props[name] === value);
  return { nodes, all, one: (name, value) => all(name, value)[0], text: textOf(tree), icons: nodes.filter(node => node.type?.icon).map(node => node.type.icon) };
}
// The fake bridge answers in promises alone, so a write and the read after it are done within a fixed number of turns.
const settle = async () => { for (let turn = 0; turn < 24; turn++) await null; };

function mount(t, { language = 'zh', ...given } = {}, api) {
  const slots = [], counts = [];
  let cursor = 0, effects = [];
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(run, deps) {
      const index = cursor++, last = slots[index];
      if (last && deps && deps.every((value, at) => Object.is(value, last.deps[at]))) return;
      effects.push(() => { last?.cleanup?.(); slots[index] = { deps, cleanup: run() }; });
    },
  };
  stubGlobals(t, { window: { agentrix: { teamMemory: api } } });
  const { TeamMemoryTab } = loadPanel(hooks, language)('TeamMemoryTab.tsx');
  const props = { projectId: 'p1', shown: true, conductor: true, seatName: seat => ({ developer: 'Developer', reviewer: 'Reviewer' })[seat] ?? seat,
    onCount: count => counts.push(count), ...given };
  const handle = {
    props, counts,
    render() {
      cursor = 0;
      const tree = TeamMemoryTab(handle.props), due = effects;
      effects = [];
      for (const run of due) run();
      return screen(tree);
    },
    // What the owner sees once main has answered.
    async shown() { handle.render(); await settle(); return handle.render(); },
  };
  return handle;
}
const within = node => screen(node);
const card = (view, id) => within(view.one('data-entry', id));
const press = (view, name, value) => view.one(name, value).props.onClick();
// Every card unfolded, as the owner reads them.
const unfold = h => { for (const node of h.render().all('data-toggle').filter(item => !item.props['aria-expanded'])) node.props.onClick(); return h.render(); };
const idsIn = (view, group) => within(view.one('data-group', group)).all('data-entry').map(node => node.props['data-entry']);
const drop = (h, id, why) => {
  press(card(h.render(), id), 'data-action', 'invalidate');
  card(h.render(), id).nodes.find(node => node.type === 'textarea').props.onChange(typed(why));
  card(h.render(), id).one('data-form', 'invalidate').props.onSubmit({ preventDefault() {} });
};

// ---- fixtures: entries as team-projection.cjs `entryOf` returns them, rules as the contract lists them ----
const proposed = at => ({ from_state: null, to_state: 'draft', actor_kind: 'role', evidence_kind: 'proposed', evidence_ref: 'run-1', occurred_at: at });
const promoted = (kind, at) => ({ from_state: 'draft', to_state: 'verified', actor_kind: 'system', evidence_kind: kind, evidence_ref: 'ref', occurred_at: at });
const entry = (id, patch = {}) => ({
  id, key: 'key-' + id, version: 1, kind: 'decision', layer: 'task', state: 'draft', state_evidence: 'proposed', task_id: 'task-aaaa1111',
  title: 'Entry ' + id, fields: { statement: 'Use SQLite.', reason: 'One file.' }, paths: ['src/a.ts'],
  author: { kind: 'role', seat: 'developer', agent: 'codex', model: 'gpt-6.2-sol', run_id: 'run-1' }, created_at: 1000,
  anchors: [], events: [proposed(1000)], ...patch,
});
const live = (id, patch = {}) => entry(id, { state: 'verified', state_evidence: 'check_pass', layer: 'team', events: [proposed(1000), promoted('check_pass', 2000)], ...patch });
const gone = (id, patch = {}) => entry(id, { state: 'invalidated', state_evidence: 'lead_drop', events: [proposed(1000),
  { from_state: 'draft', to_state: 'invalidated', actor_kind: 'orchestrator', evidence_kind: 'lead_drop', occurred_at: 2000, note: 'Not a fact.' }], ...patch });
const rule = (id, patch = {}) => ({ id, key: 'rule-' + id, version: 1, status: 'active', scope: 'project', scopePaths: [], title: 'Rule ' + id,
  body: 'Never push to main.', createdAt: 1000, confirmedAt: 1000, ...patch });

// A bridge that follows the contract: reads answer what it holds, a write changes it only when main would, and `hold` keeps a
// write unanswered until released.
function fakeBridge({ entries = [], rules = [], refuse = {}, ssh = false, hasMore = false } = {}) {
  const calls = [], held = [], state = { entries: structuredClone(entries), rules: structuredClone(rules) };
  const off = { available: false, reason: 'ssh_memory_on_desktop' };
  const move = (id, to) => { state.entries = state.entries.map(item => item.id === id ? { ...item, state: to, state_evidence: 'owner_' + to } : item); };
  const write = (name, change) => async (projectId, input) => {
    calls.push([name, projectId, input]);
    if (bridge.hold) await new Promise(resolve => held.push(resolve));
    if (ssh) return off;
    if (refuse[name]) throw new Error(refuse[name]);
    change(input);
    return { available: true };
  };
  const read = (name, value) => async projectId => {
    calls.push([name, projectId]);
    if (refuse[name]) throw new Error(refuse[name]);
    return ssh ? { ...off, [name]: [] } : { available: true, ...value() };
  };
  const nextRule = input => {
    const base = state.rules.find(item => item.id === input.ruleId), version = (base?.version ?? 0) + 1, id = 'saved-' + state.rules.length;
    state.rules = [{ ...rule(id), key: base?.key ?? 'rule-' + id, version, title: input.title, body: input.body, scopePaths: input.scopePaths }, ...state.rules];
  };
  const bridge = { calls, state, hold: false, release: () => held.splice(0).forEach(resolve => resolve()), api: {
    entries: read('entries', () => {
      const settled = state.entries.filter(item => item.state !== 'draft');
      return { entries: settled, has_more: hasMore, drafts: state.entries.length - settled.length };
    }),
    rules: read('rules', () => ({ rules: state.rules })),
    lock: write('lock', input => move(input.entryId, 'locked')),
    unlock: write('unlock', input => move(input.entryId, 'verified')),
    invalidate: write('invalidate', input => move(input.entryId, 'invalidated')),
    restore: write('restore', input => move(input.entryId, 'verified')),
    saveRule: write('saveRule', nextRule),
    revokeRule: write('revokeRule', input => {
      const base = state.rules.find(item => item.id === input.ruleId);
      state.rules = [{ ...base, id: base.id + '-revoked', version: base.version + 1, status: 'revoked', reason: input.reason }, ...state.rules];
    }),
  } };
  return bridge;
}
const writes = bridge => bridge.calls.filter(([name]) => name !== 'entries' && name !== 'rules');
const typed = value => ({ target: { value } });

test('what the team knows comes first with flagged and locked entries ahead, then the owner’s rules, then what was dropped, folded; drafts are one quiet line and nothing asks for work', async t => {
  const bridge = fakeBridge({ rules: [rule('r1')], entries: [entry('d1'), live('v-pitfall', { kind: 'pitfall' }), entry('d2', { task_id: null }), live('v-contract', { kind: 'contract' }),
    live('v-locked', { kind: 'dead_end', state: 'locked', state_evidence: 'owner_lock' }), live('v-flagged', { kind: 'pitfall', flags: ['anchor_reverted'] }),
    gone('older'), gone('newer', { events: [{ ...gone('x').events[1], occurred_at: 3000 }] })] });
  const h = mount(t, {}, bridge.api), view = await h.shown();
  assert.deepEqual(view.all('data-group').map(node => node.props['data-group']), ['live', 'rules', 'dropped']);
  assert.deepEqual(idsIn(view, 'live'), ['v-flagged', 'v-locked', 'v-contract', 'v-pitfall']);
  assert.deepEqual(view.all('data-jump').map(textOf), ['团队知道的事4', '主人规则1', '已丢弃2']);
  assert.equal(h.counts.at(-1), 5, 'the tab counts what the team holds, not the drafts');
  assert.equal(textOf(view.one('data-new-notes')), '总指挥会整理 2 条新记录。');
  assert.equal(view.all('data-entry').some(node => node.props['data-entry'].startsWith('d')), false, 'a draft has no card');
  assert.equal(view.all('data-action', 'confirm').length, 0);
  assert.doesNotMatch(unfold(h).text, /待你确认|请复核|需要你复核|待核实/);
  assert.deepEqual(idsIn(view, 'dropped'), [], 'what was dropped is folded until asked for');
  press(view, 'data-dropped-toggle');
  assert.deepEqual(idsIn(h.render(), 'dropped'), ['newer', 'older']);
  const none = await mount(t, {}, fakeBridge({ entries: [live('v1')] }).api).shown();
  assert.equal(none.one('data-new-notes'), undefined);
});

test('a search narrows the kept entries by title, text and paths, says how many it found, and Esc empties it before it reaches the dialog', async t => {
  const h = mount(t, {}, fakeBridge({ entries: [live('a', { title: 'Cache KEY' }), live('b', { kind: 'pitfall', fields: { symptom: 'Stale cache', cause: 'c', avoid: 'x' } }),
    live('c', { paths: ['electron/cache.cjs'] }), live('d')] }).api);
  await h.shown();
  const field = () => h.render().one('data-memory-search').props, found = value => { field().onChange(typed(value)); const view = h.render(); return [idsIn(view, 'live'), textOf(view.one('data-found'))]; };
  assert.equal(field()['aria-label'], '搜索团队记忆');
  assert.deepEqual(found('cache'), [['a', 'c', 'b'], '找到 3 条']);
  assert.deepEqual(h.render().all('data-kind-filter').map(textOf), ['全部3', '决定2', '踩过的坑1']);
  assert.deepEqual(found(' key  cache '), [['a'], '找到 1 条'], 'every word counts, in any order');
  assert.deepEqual(found('electron/'), [['c'], '找到 1 条']);
  assert.deepEqual(found('statement'), [[], '找到 0 条'], 'a field’s own name is not its text');
  assert.ok(h.render().one('data-empty', 'search'));
  let stopped = 0;
  const esc = () => field().onKeyDown({ key: 'Escape', stopPropagation: () => { stopped++; } });
  esc(); assert.deepEqual([stopped, field().value, idsIn(h.render(), 'live').length], [1, '', 4]);
  esc(); assert.equal(stopped, 1, 'an empty field leaves Esc to the dialog');
});

test('a kept entry says where it is proven, by file and line, or that members check first; without a place from main it says nothing', async t => {
  const proof = [{ type: 'file', ref: 'src/a.ts', detail: '  const limit = 5;', proven: true }, { type: 'file', ref: 'src/b.ts', detail: 'guess', proven: false }];
  const h = mount(t, {}, fakeBridge({ entries: [live('valid', { place: 'valid', anchors: proof }), live('pinned', { state: 'locked', place: 'valid', anchors: proof }),
    live('changed', { place: 'changed', anchors: proof }), live('none', { place: 'none' }), live('unsaid', { anchors: proof }), gone('out', { place: 'none' })] }).api);
  press(await h.shown(), 'data-dropped-toggle');
  const view = h.render(), place = id => { const node = card(view, id).one('data-place'); return node && [node.props['data-place'], textOf(node)]; };
  assert.deepEqual(['valid', 'pinned'].map(place), Array(2).fill(['valid', '出处src/a.tsconst limit = 5;']));
  assert.deepEqual(['changed', 'none'].map(place), [['check', '出处变了：成员会先核对再用'], ['check', '没有出处：成员会先核对再用']]);
  assert.deepEqual(['unsaid', 'out'].map(place), [undefined, undefined]);
});

test('each kind lays its fields out as labelled rows: a contract its terms as a list and its two sides as paths, a dead end what was tried, why not and so; never a JSON dump', async t => {
  const kinds = {
    decision: { statement: 'Keep one database.', reason: 'One writer.', alternatives: [{ option: 'Two files', rejected_because: 'they drift' }] },
    contract: { subject: 'memory:entries', terms: ['Answers within 1s', 'Never throws'], provider_paths: ['electron/features/memory/**'], consumer_paths: ['src/features/team-memory/**'] },
    constraint: { rule: 'No worktrees.', check: { command: 'node scripts/module-boundaries.cjs' } },
    pitfall: { symptom: 'Tests hang.', cause: 'An open handle.', avoid: 'Close the database.' },
    dead_end: { tried: 'Polling the file.', failed_because: 'Windows locks it.', constraint: 'Use the event.' },
  };
  const bridge = fakeBridge({ entries: Object.entries(kinds).map(([kind, fields]) => live(kind, { kind, fields })) });
  const h = mount(t, {}, bridge.api);
  await h.shown();
  const view = unfold(h);
  const rows = id => card(view, id).all('data-row', 'field').map(node => {
    const [label, value] = [node.props.children[0], node.props.children[1]].map(part => within(part));
    return [label.text, value.nodes.filter(item => item.type === 'li').map(textOf).join(' | ') || value.text, value.nodes.find(item => ['ol', 'ul', 'code'].includes(item.type))?.type ?? 'p'];
  });
  assert.deepEqual(rows('decision'), [['决定', 'Keep one database.', 'p'], ['理由', 'One writer.', 'p'], ['没选的方案', 'Two files：没选，因为they drift', 'ol']]);
  assert.deepEqual(rows('contract'), [['约定对象', 'memory:entries', 'p'], ['条款', 'Answers within 1s | Never throws', 'ol'],
    ['提供方', 'electron/features/memory/**', 'ul'], ['使用方', 'src/features/team-memory/**', 'ul']]);
  assert.deepEqual(rows('constraint'), [['规则', 'No worktrees.', 'p'], ['检查命令', 'node scripts/module-boundaries.cjs', 'code']]);
  assert.deepEqual(rows('pitfall'), [['现象', 'Tests hang.', 'p'], ['原因', 'An open handle.', 'p'], ['怎么避开', 'Close the database.', 'p']]);
  assert.deepEqual(rows('dead_end'), [['试过什么', 'Polling the file.', 'p'], ['为什么不行', 'Windows locks it.', 'p'], ['所以', 'Use the event.', 'p']]);
  assert.deepEqual(view.all('data-entry-kind').map(textOf), ['接口约定', '约束', '决定', '踩过的坑', '走不通的路']);
  assert.doesNotMatch(view.text, /[{}"]|provider_paths|failed_because/, 'no field is shown as raw JSON or by its key');
  assert.equal(textOf(card(view, 'contract').one('data-row', 'paths')), '适用文件src/a.ts', 'the files an entry applies to have their own row');
  assert.equal(card(view, 'contract').one('data-row', 'paths').props.children[1].props.children.type.name, 'PathList', 'each path is its own block');
});

test('an entry says who wrote it, by seat and model, and its state with how it got there; one no longer used says why on its folded card', async t => {
  const lead = (to, kind, patch) => ({ from_state: 'verified', to_state: to, actor_kind: 'orchestrator', evidence_kind: kind, occurred_at: 3, note: null, ...patch });
  const history = (state, ...events) => ({ state, state_evidence: events.at(-1)?.evidence_kind, events: [proposed(1), promoted('check_pass', 2), ...events] });
  const bridge = fakeBridge({ entries: [
    live('checked'), live('reviewed', { state_evidence: 'review_pass', events: [proposed(1), promoted('review_pass', 2)] }),
    live('kept', { state_evidence: 'lead_keep', events: [proposed(1), promoted('lead_keep', 2)], author: { kind: 'orchestrator', seat: null, model: null } }),
    live('pinned', history('locked', { from_state: 'verified', to_state: 'locked', actor_kind: 'owner', evidence_kind: 'owner_lock', occurred_at: 3 })),
    live('back', history('verified', { from_state: 'invalidated', to_state: 'verified', actor_kind: 'owner', evidence_kind: 'owner_restore', occurred_at: 3 })),
    entry('void', history('invalidated', lead('invalidated', 'owner_invalidate', { note: 'It was wrong.' }))), entry('led', history('invalidated', lead('invalidated', 'lead_drop', { note: 'Obvious.' }))),
    entry('rolled', history('invalidated', lead('invalidated', 'reverted'))), entry('same', history('superseded', lead('superseded', 'lead_same'))),
    entry('replaced', history('superseded', lead('superseded', 'superseded'))), entry('bare', { state: 'invalidated', state_evidence: null, events: undefined }),
  ] });
  const h = mount(t, {}, bridge.api);
  press(await h.shown(), 'data-dropped-toggle');
  let view = h.render();
  const state = id => textOf(card(view, id).one('data-state-mark')), mark = id => within(card(view, id).one('data-state-mark')).icons[0];
  assert.deepEqual(['checked', 'reviewed', 'kept', 'pinned', 'back', 'void', 'led', 'rolled', 'same', 'replaced', 'bare'].map(state), ['已保留 · 检查通过', '已保留 · 异构审查通过', '已保留 · 总指挥整理',
    '已钉住 · 检查通过', '已保留 · 主人恢复', '已丢弃 · 主人丢弃', '已丢弃 · 总指挥丢弃', '已丢弃 · 提交被回滚', '与另一条重复', '已被新版本取代', '已丢弃']);
  assert.deepEqual(['checked', 'pinned', 'void', 'same'].map(mark), ['CheckCircle', 'PushPin', 'Prohibit', 'ClockCounterClockwise'], 'each state has its own mark, not a colour alone');
  assert.deepEqual(['void', 'led', 'rolled', 'same', 'replaced', 'bare'].filter(id => card(view, id).one('data-action', 'restore')), ['void', 'led', 'rolled', 'same', 'bare'],
    'a joined double comes back like a dropped entry, a replaced version does not');
  assert.equal(textOf(card(view, 'checked').one('data-author')), '写的人：Developer · GPT-6.2-Sol');
  assert.equal(textOf(card(view, 'kept').one('data-author')), '写的人：总指挥 · 模型未知', 'an author main could not name is said to be unknown');
  const why = id => textOf(card(view, id).one('data-row', 'reason'));
  assert.deepEqual(['void', 'led', 'rolled', 'same', 'replaced', 'bare'].map(id => why(id).replace('为什么不再用', '')), ['It was wrong.', 'Obvious.', '它依据的提交已全部被回滚，Kapelo 自动丢弃了它。',
    '它和另一条说的是同一件事，团队只读那一条。', '已有更新的版本取代它。', '没有留下原因。']);
  assert.equal(card(view, 'checked').one('data-row', 'reason'), undefined);
  view = unfold(h);
  assert.equal(textOf(card(view, 'pinned').one('data-row', 'trail')), '状态记录已提出at 1检查通过at 2已钉住at 3');
  assert.equal(textOf(card(view, 'rolled').one('data-row', 'trail')), '状态记录已提出at 1检查通过at 2已丢弃 · 提交被回滚at 3');
  assert.equal(textOf(card(view, 'pinned').one('data-row', 'key')), '条目编号key-pinned第 1 版');
});

test('evidence reads in two rows that never mix: what the program verified under a filled seal, what was only claimed under a question mark, each with a count and a sentence when empty', async t => {
  const anchors = [
    { type: 'commit', ref: '0123456789abcdef0123456789abcdef01234567', detail: 'adds the table', proven: true },
    { type: 'file', ref: 'docs/missing.md', detail: null, proven: false }, { type: 'check', ref: 'npm test', detail: 'passed', proven: true, origin: 'program' },
    { type: 'run', ref: 'run-9', proven: false }, { type: 'file', ref: 'src/a.ts', proven: false },
  ];
  const bridge = fakeBridge({ entries: [live('mixed', { anchors }), live('bare'), live('claims', { anchors: anchors.filter(anchor => !anchor.proven) })] });
  const h = mount(t, {}, bridge.api);
  await h.shown();
  const view = unfold(h);
  const row = (id, kind) => within(card(view, id).one('data-row', kind));
  const refs = (id, kind) => row(id, kind).all('data-anchor').map(node => textOf(node));
  assert.deepEqual(refs('mixed', 'proven'), ['Git 提交0123456789adds the table', '检查npm testpassed程序补记']);
  assert.deepEqual(refs('mixed', 'claimed'), ['文件docs/missing.md', '运行run-9', '文件src/a.ts']);
  assert.equal(row('mixed', 'proven').all('title', anchors[0].ref).length, 1, 'a shortened commit keeps its whole id');
  // What the program wrote itself is said in the owner's language; an author's own detail stays as written.
  const written = ['recorded for the task', 'observed pass: node --test a.cjs', 'observed fail: npm run lint', 'observed error: npm test', 'observed by me'];
  const other = mount(t, {}, fakeBridge({ entries: [live('own', { anchors: written.map(detail => ({ type: 'check', ref: 'c', detail, proven: true })) })] }).api);
  await other.shown();
  const own = unfold(other);
  assert.deepEqual(within(card(own, 'own').one('data-row', 'proven')).all('className', 'tm-anchor-detail').map(textOf),
    ['任务记录的提交', '程序看到通过：node --test a.cjs', '程序看到失败：npm run lint', '程序看到出错：npm test', 'observed by me']);
  for (const id of ['mixed', 'bare', 'claims']) {
    assert.deepEqual(card(view, id).all('data-row').map(node => node.props['data-row']).filter(kind => kind === 'proven' || kind === 'claimed'), ['proven', 'claimed']);
    assert.deepEqual([row(id, 'proven').icons, row(id, 'claimed').icons], [['SealCheck'], ['Question']], 'the two rows differ by their mark');
  }
  const seal = (id, at) => at.nodes.find(node => node.type.icon === 'SealCheck').props.weight;
  assert.deepEqual([seal('mixed', row('mixed', 'proven')), seal('mixed', within(card(view, 'mixed').one('data-proven')))], ['fill', 'fill']);
  assert.deepEqual([seal('bare', row('bare', 'proven')), seal('bare', within(card(view, 'bare').one('data-proven', 0)))], ['regular', 'regular'],
    'nothing verified: the seal is hollow, so a filled seal never stands beside a zero');
  assert.match(row('mixed', 'proven').text, /^程序已核实2Kapelo 自己查到了这些记录。提交和检查是证明；文件和运行只说明出处。/);
  assert.match(row('mixed', 'claimed').text, /^仅为声称3写的人这么说，Kapelo 没有查到对应的记录。/);
  assert.equal(row('bare', 'proven').text, '程序已核实0没有程序核实过的证据。');
  assert.equal(row('bare', 'claimed').text, '仅为声称0没有只凭声称的证据。');
  assert.equal(row('claims', 'proven').text, '程序已核实0没有程序核实过的证据。', 'an entry resting on claims alone says that nothing was verified');
  assert.deepEqual([card(view, 'mixed').one('data-proven').props['data-proven'], card(view, 'mixed').one('data-claimed').props['data-claimed']], [2, 3]);
  assert.deepEqual(row('mixed', 'proven').all('className', 'tm-proof is-proven').length + row('mixed', 'claimed').all('className', 'tm-proof is-claimed').length, 2);
  const css = readCss('src/features/team-memory/team-memory.css');
  assertRule(css, '.tm-proof', { border: '1px solid var(--border-hover)' });
  assertRule(css, '.tm-proof.is-claimed', { 'border-style': 'dashed' });
  assertRule(css, '.tm-count.is-proven:not([data-proven="0"]) > svg', { color: 'var(--success)' });
  assertRule(css, '.tm-count > svg', { color: 'var(--text-2)' });
});

test('a flagged entry comes first, opens by itself and says what its flag means', async t => {
  const holding = [{ run_id: 'run-7', seat: 'reviewer', version: 1 }, { run_id: 'run-8', seat: 'developer', version: 1 }, { run_id: 'run-9', seat: 'reviewer', version: 1 }];
  const bridge = fakeBridge({ entries: [live('plain', { flags: [] }), live('reverted', { flags: ['anchor_reverted'] }),
    live('stale', { kind: 'contract', flags: ['contract_outdated', 'later_flag'], outdated_runs: holding })] });
  const view = await mount(t, {}, bridge.api).shown();
  assert.deepEqual(within(view.one('data-group', 'live')).all('data-entry').map(node => node.props['data-entry']), ['stale', 'reverted', 'plain']);
  assert.equal(textOf(view.one('data-flagged')), '其中 2 条带有提醒，排在最前。');
  assert.equal(textOf(card(view, 'reverted').one('data-flag', 'anchor_reverted')),
    '它依据的提交已全部被回滚，这条可能不再成立。');
  assert.equal(textOf(card(view, 'stale').one('data-flag', 'contract_outdated')),
    '正在运行的 Reviewer、Developer 手里还是这条约定的旧版本。它们交回时会被退回一次，按现在这版重新核对。', 'the seats that hold the old version are named once each');
  assert.equal(textOf(card(view, 'stale').one('data-flag', 'later_flag')), '这条带有提醒（later_flag）。', 'a flag this version does not know is still shown');
  assert.equal(within(card(view, 'reverted').one('data-flag')).icons[0], 'Warning', 'the warning has a mark and words');
  assert.deepEqual(['reverted', 'plain'].map(id => card(view, id).one('data-toggle').props['aria-expanded']), [true, false]);
});

test('each entry action calls its bridge method with the contract’s input and shows its result at once, named as under way, then the list main sent back', async t => {
  const bridge = fakeBridge({ entries: [gone('g1'), live('v1'), live('l1', { state: 'locked' })] });
  const h = mount(t, {}, bridge.api);
  press(await h.shown(), 'data-dropped-toggle');
  let view = unfold(h);
  assert.deepEqual(['g1', 'v1', 'l1'].map(id => card(view, id).all('data-action').map(node => node.props['data-action'])),
    [['restore'], ['lock', 'invalidate'], ['unlock']]);
  assert.match(card(view, 'l1').text, /要丢弃，先取消钉住。/, 'a locked entry says why it cannot be dropped');
  const steps = [['g1', 'restore', 'restore', '正在恢复…', 'verified', '已恢复，成员又能读到它。'],
    ['v1', 'lock', 'lock', '正在钉住…', 'locked', '已钉住，自动流程不会替换或丢弃它。'], ['l1', 'unlock', 'unlock', '正在取消钉住…', 'verified', '已取消钉住。']];
  for (const [id, action, method, busy, state, notice] of steps) {
    bridge.hold = true;
    press(card(h.render(), id), 'data-action', action);
    view = h.render();
    assert.deepEqual(writes(bridge).at(-1), [method, 'p1', { entryId: id }]);
    assert.match(textOf(card(view, id).one('data-state-mark')), new RegExp(busy + '$'), 'the card says that main has not answered yet');
    assert.equal(textOf(view.one('data-memory-notice')), '', 'and nothing says it is done');
    assert.ok(view.all('data-action').every(node => node.props.disabled), 'one action at a time');
    assert.equal(view.one('data-entry', id).props['data-state'], state, 'the result shows before main answers');
    bridge.hold = false; bridge.release();
    await settle();
    view = h.render();
    assert.equal(view.one('data-entry', id).props['data-state'], state);
    assert.equal(textOf(view.one('data-memory-notice')), notice);
  }
  assert.equal(writes(bridge).length, 3);
});

test('dropping asks for the reason and the confirmation in one step and can be undone right after; a refusal shows main’s message on the card and the entry stays as it was', async t => {
  const refuse = {}, bridge = fakeBridge({ entries: [live('v1'), live('v2')], refuse }), h = mount(t, {}, bridge.api);
  await h.shown();
  press(card(unfold(h), 'v1'), 'data-action', 'invalidate');
  const form = () => card(h.render(), 'v1').one('data-form', 'invalidate'), words = () => within(form()).nodes.find(node => node.type === 'textarea').props;
  assert.equal(writes(bridge).length, 0, '丢弃… only opens the form');
  assert.match(textOf(form()), /丢弃原因（必填）.*随时可以恢复。/);
  assert.equal(card(h.render(), 'v1').one('data-submit').props.disabled, true, 'no reason, no drop');
  words().onChange(typed('   '));
  assert.equal(card(h.render(), 'v1').one('data-submit').props.disabled, true, 'blank space is not a reason');
  // Esc cancels the form and never reaches the dialog, which would close on it.
  let stopped = 0;
  form().props.onKeyDown({ key: 'Escape', stopPropagation: () => { stopped++; } });
  assert.deepEqual([stopped, form()], [1, undefined]);
  bridge.hold = true; drop(h, 'v1', ' Superseded by the new schema. ');
  assert.deepEqual([idsIn(h.render(), 'live'), h.render().one('data-undo')], [['v2'], undefined], 'it leaves at once; nothing to undo before main took it');
  bridge.hold = false; bridge.release(); await settle();
  assert.deepEqual(writes(bridge), [['invalidate', 'p1', { entryId: 'v1', reason: 'Superseded by the new schema.' }]]);
  assert.equal(textOf(h.render().one('data-memory-notice')), '已丢弃，成员不再读到它。撤销');
  // Undo that main refuses: the folded group opens, so the reason is seen.
  refuse.restore = 'disk full'; press(h.render(), 'data-undo'); await settle();
  assert.equal(textOf(within(h.render().one('data-group', 'dropped')).one('data-failure')), '没有完成：disk full');
  delete refuse.restore; press(card(h.render(), 'v1'), 'data-action', 'restore'); await settle();
  let view = h.render();
  assert.deepEqual(writes(bridge).at(-1), ['restore', 'p1', { entryId: 'v1' }]);
  assert.deepEqual([idsIn(view, 'live').sort(), textOf(view.one('data-memory-notice')), view.one('data-undo')], [['v1', 'v2'], '已恢复，成员又能读到它。', undefined]);
  drop(h, 'v1', 'Wrong'); await settle(); press(h.render(), 'data-undo'); await settle();
  assert.equal(idsIn(h.render(), 'live').length, 2, 'undo right after brings it back');
  refuse.lock = 'Only a kept entry is pinned'; press(card(h.render(), 'v2'), 'data-action', 'lock'); await settle();
  view = h.render();
  assert.equal(textOf(card(view, 'v2').one('data-failure')), '没有完成：Only a kept entry is pinned');
  assert.equal(card(view, 'v2').one('data-failure').props.role, 'alert');
  assert.equal(view.one('data-entry', 'v2').props['data-state'], 'verified');
  assert.equal(textOf(view.one('data-memory-notice')), '');
  assert.equal(card(view, 'v2').one('data-action', 'lock').props.disabled, false, 'the owner can try again');
});

test('an app without restore still drops an entry and lists it with its reason, and offers no way back it does not have', async t => {
  const bridge = fakeBridge({ entries: [live('v1'), gone('g1')] }), h = mount(t, {}, bridge.api);
  delete bridge.api.restore;
  press(await h.shown(), 'data-dropped-toggle'); unfold(h);
  assert.equal(h.render().one('data-action', 'restore'), undefined);
  press(card(h.render(), 'v1'), 'data-action', 'invalidate');
  assert.doesNotMatch(textOf(card(h.render(), 'v1').one('data-form')), /恢复/);
  press(card(h.render(), 'v1'), 'data-cancel');
  drop(h, 'v1', 'Wrong'); await settle();
  assert.deepEqual([textOf(h.render().one('data-memory-notice')), h.render().one('data-undo'), idsIn(h.render(), 'dropped').length], ['已丢弃，成员不再读到它。', undefined, 2]);
});

test('a write main refuses for the record’s state says why in words', async t => {
  const bridge = fakeBridge({ entries: [live('v1')] }), h = mount(t, {}, bridge.api);
  const view = await h.shown();
  // The record changed under the panel: main names the reason, the panel says it in words.
  const refusals = [['lock', 'entry_not_verified', '只有团队正在用的条目可以钉住。请刷新后再看。'], ['lock', 'unknown_record', '找不到这条记录。请刷新后再看。'],
    ['lock', 'entry_not_locked', '这条现在没有钉住。请刷新后再看。'], ['lock', 'entry_locked', '这条已钉住：先取消钉住，才能丢弃。'],
    ['lock', 'entry_invalidated', '这条已经丢弃了。请刷新后再看。'], ['lock', 'entry_not_invalidated', '这条现在没有被丢弃。请刷新后再看。'],
    ['lock', 'another_version_live', '团队正在用它的另一个版本：先丢弃那一版，才能恢复这条。'], ['lock', 'stale_rule', '这条规则已经有更新的版本。请刷新后在最新版本上修改。'],
    ['lock', 'later_reason', '团队记忆现在不可用（later_reason）。请稍后重试。']];
  press(card(view, 'v1'), 'data-toggle');
  for (const [action, reason, words] of refusals) {
    bridge.api[action] = async () => ({ available: false, reason });
    press(card(h.render(), 'v1'), 'data-action', action);
    await settle();
    assert.equal(textOf(card(h.render(), 'v1').one('data-failure')), '没有完成：' + words);
    assert.equal(textOf(h.render().one('data-memory-notice')), '', 'a refused write is never announced as done');
  }
});

test('the owner writes a rule, edits it as a new version with the old one kept under it, and revokes it with a reason', async t => {
  const bridge = fakeBridge({ rules: [rule('r1', { scopePaths: ['src/features/**'] })], refuse: {} });
  const h = mount(t, {}, bridge.api);
  let view = await h.shown();
  const rules = () => within(h.render().one('data-group', 'rules'));
  assert.equal(textOf(view.one('data-rule', 'r1')), 'Rule r1生效中 · 第 1 版Never push to main.适用范围src/features/**at 1000编辑撤销…');
  press(view, 'data-new-rule');
  assert.equal(rules().one('data-submit').props.disabled, true, 'a rule needs a title and a text');
  for (const [at, value] of ['No force push', 'Never rewrite published history.', ' src/**\n\n docs/** '].entries()) {
    within(rules().one('data-form', 'rule')).nodes.filter(node => node.type === 'input' || node.type === 'textarea')[at].props.onChange(typed(value));
  }
  const fields = () => within(rules().one('data-form', 'rule')).nodes.filter(node => node.type === 'input' || node.type === 'textarea');
  assert.deepEqual(fields().map(node => node.props.maxLength), [200, 4000, undefined], 'the form holds what main accepts');
  fields()[2].props.onChange(typed(Array.from({ length: 21 }, (_, at) => 'src/' + at).join('\n')));
  assert.equal(textOf(rules().one('data-paths-error')), '最多 20 个路径，每个不超过 200 个字符。');
  assert.equal(rules().one('data-submit').props.disabled, true);
  fields()[2].props.onChange(typed(' src/**\n\n docs/** '));
  assert.equal(rules().one('data-paths-error'), undefined);
  rules().one('data-form', 'rule').props.onSubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual(writes(bridge).at(-1), ['saveRule', 'p1', { title: 'No force push', body: 'Never rewrite published history.', scopePaths: ['src/**', 'docs/**'] }]);
  assert.equal(textOf(h.render().one('data-memory-notice')), '规则已保存，对每个角色生效。');
  assert.equal(rules().all('data-rule').length, 2);
  // Editing writes the next version of the rule it started from; the version before stays under it.
  press(within(rules().one('data-rule', 'r1')), 'data-action', 'edit');
  const editing = () => within(rules().one('data-rule', 'r1'));
  assert.equal(editing().one('data-submit').props.disabled, true, 'nothing changed yet');
  assert.match(editing().text, /保存后成为第 2 版并立即生效，现在这一版留在历史里。/);
  let stopped = 0;
  editing().nodes.filter(node => node.type === 'textarea')[0].props.onChange(typed('Never push to main or release.'));
  editing().one('data-form', 'rule').props.onKeyDown({ key: 'Escape', stopPropagation: () => { stopped++; } });
  assert.ok(stopped === 1 && editing().one('data-form', 'rule'), 'Esc keeps a changed rule open and goes no further');
  editing().one('data-form', 'rule').props.onSubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual(writes(bridge).at(-1), ['saveRule', 'p1', { ruleId: 'r1', title: 'Rule r1', body: 'Never push to main or release.', scopePaths: ['src/features/**'] }]);
  const saved = bridge.state.rules[0].id, line = () => within(rules().one('data-rule', saved));
  assert.match(line().text, /^Rule r1生效中 · 第 2 版Never push to main or release\./);
  press(line(), 'data-rule-history');
  assert.match(textOf(line().one('data-older', 'r1')), /^第 1 版Rule r1at 1000Never push to main\./);
  // Revoking: the reason and the confirmation together.
  press(line(), 'data-action', 'revoke');
  assert.equal(line().one('data-submit').props.disabled, true);
  line().nodes.find(node => node.type === 'textarea').props.onChange(typed('The branch is protected now.'));
  line().one('data-form', 'revoke').props.onSubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual(writes(bridge).at(-1), ['revokeRule', 'p1', { ruleId: saved, reason: 'The branch is protected now.' }]);
  view = h.render();
  assert.equal(textOf(view.one('data-memory-notice')), '规则已撤销，角色不再读到它。');
  assert.equal(textOf(view.one('data-jump', 'tm-rules')), '主人规则1', 'a revoked rule is no longer counted');
  press(view, 'data-rules-ended');
  assert.match(textOf(rules().one('data-status', 'revoked')), /已撤销 · 第 3 版/);
  assert.equal(within(rules().one('data-status', 'revoked')).one('data-action'), undefined, 'a revoked rule has no action');
  assert.equal(textOf(within(rules().one('data-status', 'revoked')).one('data-row', 'reason')), '撤销原因The branch is protected now.');
  // The reason is shown when main sends it; a revoked rule without one has no such row.
  const bare = mount(t, {}, fakeBridge({ rules: [rule('gone', { status: 'revoked' })] }).api);
  press(await bare.shown(), 'data-rules-ended');
  const gone = within(bare.render().one('data-rule', 'gone'));
  assert.deepEqual(gone.all('data-row').map(node => node.props['data-row']), ['scope']);
});

test('an SSH project shows one sentence and no lists; a failed read shows main’s message and leaves the other list readable', async t => {
  const remote = fakeBridge({ entries: [live('d1')], ssh: true }), far = mount(t, {}, remote.api), view = await far.shown();
  assert.equal(view.text, '团队记忆保存在这台电脑上，远程（SSH）项目暂时还不能使用。');
  assert.equal(view.all('data-group').length + view.all('data-action').length, 0);
  assert.deepEqual(far.counts, [], 'the tab shows no count for a project whose memory is elsewhere');
  const broken = fakeBridge({ rules: [rule('r1')], refuse: { entries: 'memory.db is locked' } }), half = await mount(t, {}, broken.api).shown();
  assert.equal(textOf(half.one('data-entries-error')), '没有读到团队记忆：memory.db is locked');
  assert.deepEqual(half.all('data-group').map(node => node.props['data-group']), ['rules'], 'no empty state stands in for a list that was not read');
  assert.equal(half.all('data-rule', 'r1').length, 1);
  const norules = fakeBridge({ entries: [live('d1')], refuse: { rules: "No handler registered for 'memory:rules'" } }), other = await mount(t, {}, norules.api).shown();
  assert.equal(textOf(other.one('data-rules-error')), "没有读到主人规则：No handler registered for 'memory:rules'");
  assert.equal(other.one('data-empty', 'rules'), undefined);
  assert.equal(other.all('data-entry', 'd1').length, 1);
  // A write an SSH project answers as unavailable is a failure in words, never a silent no-op.
  const late = fakeBridge({ entries: [live('d1')] }), h = mount(t, {}, late.api);
  await h.shown();
  const ready = unfold(h);
  late.api.lock = async () => ({ available: false, reason: 'ssh_memory_on_desktop' });
  press(card(ready, 'd1'), 'data-action', 'lock');
  await settle();
  assert.equal(textOf(card(h.render(), 'd1').one('data-failure')), '没有完成：团队记忆保存在这台电脑上，远程（SSH）项目暂时还不能使用。');
});

test('each empty group says in one sentence what would appear there, and with conductor mode off the panel says roles only use the memory in conductor mode', async t => {
  const h = mount(t, { conductor: false }, fakeBridge().api), first = h.render();
  assert.equal(first.text, '正在读取团队记忆…', 'nothing is claimed before main answers');
  await settle();
  const view = h.render();
  assert.deepEqual(view.all('data-empty').map(node => [node.props['data-empty'], textOf(node)]), [
    ['live', '团队还没有记下什么。成员在工作中学到的事，经总指挥整理后会出现在这里。'],
    ['rules', '还没有主人规则。你写下的规则会交给每个角色，作为必须遵守的红线。']]);
  assert.equal(view.one('data-memory-search'), undefined, 'nothing to search yet');
  assert.deepEqual(view.all('data-jump').map(textOf), ['团队知道的事0', '主人规则0', '已丢弃0']);
  assert.equal(textOf(view.one('data-mode-note')), '指挥家模式已关闭：这些记忆仍然保留，但角色只在指挥家模式下读取和提出它们。');
  press(view, 'data-dropped-toggle');
  assert.equal(textOf(h.render().one('data-empty', 'dropped')), '没有丢弃或被取代的条目。');
  assert.deepEqual(h.counts.at(-1), 0);
  const on = await mount(t, { conductor: true }, fakeBridge({ entries: [live('only')] }).api).shown();
  assert.equal(on.one('data-mode-note'), undefined);
  assert.deepEqual(on.all('data-empty').map(node => node.props['data-empty']), ['rules'], 'one entry: its group has no empty sentence');
});

test('1,000 entries are drawn in parts, stay folded, narrow by kind and say when main held more back; a hidden tab draws nothing and reads again when shown', async t => {
  const kinds = ['contract', 'constraint', 'decision', 'pitfall', 'dead_end'];
  const many = [entry('d1'), ...Array.from({ length: 1000 }, (_, at) => live('v' + at, { kind: kinds[at % 5], title: 'T'.repeat(160) })), ...Array.from({ length: 101 }, (_, at) => gone('g' + at))];
  const bridge = fakeBridge({ entries: many, hasMore: true }), h = mount(t, { shown: false }, bridge.api);
  assert.equal(h.render().nodes.length, 0, 'the tab draws nothing while another tab shows');
  await settle();
  h.render();
  assert.deepEqual([h.counts.at(-1), bridge.calls.length], [1000, 2], 'it has read once, for the tab’s count');
  h.props.shown = true;
  let view = await h.shown();
  const drawn = group => idsIn(h.render(), group).length, more = group => within(h.render().one('data-group', group)).one('data-show-more');
  assert.equal(bridge.calls.length, 4, 'showing the tab reads again');
  assert.deepEqual(view.all('data-jump').map(textOf), ['团队知道的事1000', '主人规则0', '已丢弃101']);
  assert.equal(view.all('data-toggle').filter(node => node.props['aria-expanded']).length, 0, 'an entry is one line each until it is opened');
  assert.deepEqual([drawn('live'), textOf(more('live'))], [100, '再显示 100 条']);
  more('live').props.onClick(); assert.equal(drawn('live'), 200);
  assert.deepEqual(view.all('data-kind-filter').map(textOf), ['全部1000', '接口约定200', '约束200', '决定200', '踩过的坑200', '走不通的路200']);
  press(view, 'data-kind-filter', 'pitfall');
  assert.equal(drawn('live'), 100, 'another selection starts from its first part');
  more('live').props.onClick(); assert.deepEqual([drawn('live'), more('live')], [200, undefined]);
  press(view, 'data-dropped-toggle');
  assert.deepEqual([drawn('dropped'), textOf(more('dropped'))], [100, '再显示 1 条']);
  view = h.render();
  assert.equal(view.one('data-kind-filter', 'pitfall').props['aria-pressed'], true);
  assert.equal(textOf(view.one('data-more')), '只列出了最新的 1101 条，更早的没有显示。');
  press(view, 'data-memory-refresh');
  assert.deepEqual([textOf(h.render().one('data-memory-refresh')), h.render().one('data-memory-refresh').props.disabled], ['正在读取…', true]);
  await settle();
  assert.equal(textOf(h.render().one('data-memory-refresh')), '刷新');
});

test('every phrase of the panel has an English entry and the panel reads in English with no Chinese left', async t => {
  const files = fs.readdirSync(DIR).filter(name => /\.tsx?$/.test(name)).map(name => 'src/features/team-memory/' + name);
  const phrases = files.flatMap(file => sourceNodes(file, node => ts.isStringLiteralLike(node) && /[一-鿿]/.test(node.text)).map(node => node.text));
  assert.ok(phrases.length > 100);
  assert.deepEqual(phrases.filter(text => !Object.hasOwn(en, text)), []);
  assert.equal(en['团队记忆'], 'Team memory', 'the tab’s own name');
  const bridge = fakeBridge({ rules: [rule('r1')], entries: [entry('n1'), gone('g1'), live('d1', { kind: 'contract', place: 'none', fields: { subject: 'S', terms: ['a'], provider_paths: ['src/**'] } }),
    live('v1', { kind: 'dead_end', fields: { tried: 'a', failed_because: 'b', constraint: 'c' }, flags: ['anchor_reverted'] })] });
  const h = mount(t, { language: 'en', conductor: false }, bridge.api);
  press(await h.shown(), 'data-dropped-toggle');
  const view = unfold(h);
  assert.doesNotMatch(view.text, /[一-鿿]/);
  assert.deepEqual(view.all('data-jump').map(textOf), ['What the team knows2', 'Owner rules1', 'Dropped1']);
  assert.match(card(view, 'd1').text, /Written by Developer · GPT-6.2-Sol.*Proven0No evidence that Kapelo verified\..*Claimed only0/);
  assert.equal(textOf(card(view, 'v1').one('data-state-mark')), 'Kept · Check passed');
});

test('the preload sends each team memory call on its channel with the project and the input, and rejects with main’s message', async () => {
  const sent = [];
  let bridge, reply = { ok: true, value: { available: true } };
  loadPreload('electron/preload.cjs', { contextBridge: { exposeInMainWorld: (_name, api) => { bridge = api; } },
    ipcRenderer: { invoke: async (...args) => { sent.push(args); return reply; }, on() {}, send() {}, removeListener() {} } });
  const input = { entryId: 'e1', reason: 'why' }, saved = { ruleId: 'r1', title: 'T', body: 'B', scopePaths: ['src/**'] };
  const calls = [['entries', 'memory:entries', {}], ['rules', 'memory:rules', {}], ['confirm', 'memory:entry-confirm', { entryId: 'e1' }],
    ['lock', 'memory:entry-lock', { entryId: 'e1' }], ['unlock', 'memory:entry-unlock', { entryId: 'e1' }], ['invalidate', 'memory:entry-invalidate', input], ['restore', 'memory:entry-restore', { entryId: 'e1' }],
    ['saveRule', 'memory:rule-save', saved], ['revokeRule', 'memory:rule-revoke', { ruleId: 'r1', reason: 'why' }]];
  assert.deepEqual(Object.keys(bridge.teamMemory).sort(), calls.map(([name]) => name).sort());
  for (const [name, channel, given] of calls) {
    assert.deepEqual(await bridge.teamMemory[name]('p1', ...(Object.keys(given).length ? [given] : [])), { available: true });
    assert.deepEqual(sent.at(-1), [channel, 'p1', given]);
  }
  reply = { ok: false, error: 'Invalid team memory request.' };
  await assert.rejects(bridge.teamMemory.lock('p1', { entryId: 'e1' }), { message: 'Invalid team memory request.' });
  reply = { ok: true, value: { available: false, reason: 'ssh_memory_on_desktop' } };
  assert.deepEqual(await bridge.teamMemory.entries('p1'), reply.value, 'an unavailable answer is main’s value, for the panel to put in words');
});

test('another project starts clean: no form, message, filter or entry of the last one stays, and its late answer changes nothing', async t => {
  const bridge = fakeBridge({ entries: [live('d1', { flags: ['f'] }), live('v1'), live('c1', { flags: ['f'], kind: 'constraint' })], rules: [rule('r1')] }), entries = bridge.api.entries;
  bridge.api.entries = projectId => projectId === 'p1' ? entries(projectId) : Promise.resolve({ available: true, entries: [live('other', { flags: ['f'] })], has_more: false });
  const h = mount(t, {}, bridge.api);
  const go = async projectId => { h.props.projectId = projectId; h.render(); await settle(); return h.render(); };
  for (const answer of [{ available: true }, { available: false, reason: 'entry_locked' }, new Error('late')]) {
    let release;
    bridge.api.lock = () => new Promise((resolve, reject) => { release = () => answer instanceof Error ? reject(answer) : resolve(answer); });
    let view = await go('p1');
    press(view, 'data-kind-filter', 'decision');
    view.one('data-memory-search').props.onChange(typed('d1'));
    press(card(view, 'd1'), 'data-action', 'invalidate');
    assert.ok(h.render().one('data-form', 'invalidate'));
    press(card(view, 'd1'), 'data-action', 'lock');
    h.props.projectId = 'p2';
    h.render();
    assert.equal(['d1', 'v1', 'c1'].some(id => h.render().one('data-entry', id)), false, 'nothing of the last project can be acted on while the new one is read');
    await settle();
    release();
    await settle();
    view = h.render();
    assert.deepEqual(view.all('data-entry').map(node => node.props['data-entry']), ['other']);
    assert.deepEqual(['data-form', 'data-failure'].map(name => view.one(name)), [undefined, undefined]);
    assert.equal(textOf(view.one('data-memory-notice')), '');
    assert.equal(card(view, 'other').one('data-action', 'lock').props.disabled, false, 'the last project’s action does not hold this one');
    assert.equal((await go('p1')).one('data-kind-filter', '').props['aria-pressed'], true, 'the filter is not carried over');
    assert.equal(h.render().one('data-memory-search').props.value, '', 'nor the search');
  }
});

test('a project shown before opens with its own lists as last read, in the first render already, while they are read again', async t => {
  const bridge = fakeBridge({ entries: [live('d1')] }), entries = bridge.api.entries;
  bridge.api.entries = projectId => projectId === 'p1' ? entries(projectId) : Promise.resolve({ available: true, entries: [live('other')] });
  const h = mount(t, {}, bridge.api), ids = () => h.render().all('data-entry').map(node => node.props['data-entry']);
  await h.shown(); h.props.projectId = 'p2';
  assert.ok(h.render().one('data-loading'), 'a project never read says that it is read, and shows nothing of the other');
  await settle(); assert.deepEqual(ids(), ['other']);
  bridge.state.entries = [...bridge.state.entries, live('d2')]; h.props.projectId = 'p1';
  assert.deepEqual(ids(), ['d1']); await settle(); assert.deepEqual(ids(), ['d1', 'd2']);
});

test('a refused rule leaves the list again and its form comes back with the words; a new, an edited and a revoked rule show at once', async t => {
  const bridge = fakeBridge({ rules: [rule('r1')], refuse: { saveRule: 'disk full' } }), h = mount(t, {}, bridge.api), rules = () => within(h.render().one('data-group', 'rules'));
  const fields = () => within(rules().one('data-form', 'rule')).nodes.filter(node => node.type === 'input' || node.type === 'textarea');
  const submit = kind => rules().one('data-form', kind).props.onSubmit({ preventDefault() {} }), mark = id => textOf(within(rules().one('data-rule', id)).one('data-state-mark'));
  press(await h.shown(), 'data-new-rule'); fields()[0].props.onChange(typed('Title')); fields()[1].props.onChange(typed('Body'));
  bridge.hold = true; submit('rule');
  assert.deepEqual([rules().one('data-form'), mark('new-rule')], [undefined, '生效中 · 正在保存…']);
  bridge.release(); await settle();
  assert.deepEqual([fields()[0].props.value, fields()[1].props.value, textOf(rules().one('data-failure'))], ['Title', 'Body', '没有完成：disk full']);
  assert.equal(textOf(h.render().one('data-jump', 'tm-rules')), '主人规则1');
  press(rules(), 'data-cancel'); press(within(rules().one('data-rule', 'r1')), 'data-action', 'edit'); fields()[0].props.onChange(typed('New title')); submit('rule');
  assert.match(textOf(rules().one('data-rule', 'r1')), /^New title生效中 · 正在保存…/);
  bridge.release(); await settle(); press(rules(), 'data-cancel');
  press(within(rules().one('data-rule', 'r1')), 'data-action', 'revoke'); within(rules().one('data-rule', 'r1')).nodes.find(node => node.type === 'textarea').props.onChange(typed('Old'));
  submit('revoke'); assert.equal(textOf(h.render().one('data-jump', 'tm-rules')), '主人规则0');
  bridge.release(); await settle(); assert.equal(textOf(h.render().one('data-memory-notice')), '规则已撤销，角色不再读到它。');
});

test('the routing dialog mounts the panel anew for each project', () => {
  const [tab] = sourceNodes('src/features/agents/SeatsDialog.tsx', node => ts.isJsxSelfClosingElement(node) && node.tagName.getText() === 'TeamMemoryTab');
  const key = tab.attributes.properties.find(attribute => attribute.name?.getText() === 'key');
  assert.equal(key?.initializer.expression.getText(), 'props.projectId');
});

test('two presses in one frame write once, and what main took is in the project’s kept lists though the panel is gone; an older read never takes its place', async t => {
  const bridge = fakeBridge({ entries: [live('d1')] }), h = mount(t, {}, bridge.api), old = Promise.withResolvers(), { entries } = bridge.api;
  const state = async () => { await settle(); return h.render().one('data-entry', 'd1').props['data-state']; };
  await h.shown(); const view = unfold(h); bridge.hold = true;
  press(card(view, 'd1'), 'data-action', 'lock'); press(card(view, 'd1'), 'data-action', 'lock');
  assert.equal(writes(bridge).length, 1);
  // The owner leaves, comes back (a read main answers late, with what it held before) and leaves again before main took the write.
  const go = projectId => { h.props.projectId = projectId; h.render(); };
  go('p2'); bridge.api.entries = projectId => projectId === 'p1' ? old.promise : entries(projectId);
  go('p1'); go('p2'); bridge.api.entries = projectId => projectId === 'p1' ? new Promise(() => {}) : entries(projectId);
  bridge.release(); await settle(); old.resolve({ available: true, entries: [live('d1')] }); await settle();
  h.props.projectId = 'p1'; assert.equal(await state(), 'locked');
});

test('the newest read of a project is the one kept, also over one a panel that is gone began', async t => {
  const reads = [], bridge = fakeBridge(), h = mount(t, {}, bridge.api), ids = () => h.render().all('data-entry').map(node => node.props['data-entry']);
  bridge.api.entries = projectId => projectId !== 'p1' ? Promise.resolve({ available: true, entries: [] }) : new Promise(resolve => reads.push(id => resolve({ available: true, entries: [live(id)] })));
  const go = async projectId => { h.props.projectId = projectId; h.render(); await settle(); };
  h.render(); await settle(); await go('p2'); await go('p1'); assert.equal(reads.length, 2);
  await go('p2'); reads[1]('new'); await settle(); reads[0]('old'); await settle();
  h.props.projectId = 'p1'; assert.deepEqual(ids(), ['new']);
});

test('an action that succeeds on one entry leaves the form open on another, its words included', async t => {
  const bridge = fakeBridge({ entries: [live('d1'), live('d2')] }), h = mount(t, {}, bridge.api);
  const reason = () => within(card(h.render(), 'd1').one('data-form', 'invalidate')).nodes.find(node => node.type === 'textarea').props;
  await h.shown(); press(card(unfold(h), 'd1'), 'data-action', 'invalidate'); reason().onChange(typed('Out of date'));
  press(card(h.render(), 'd2'), 'data-action', 'lock'); await settle();
  assert.deepEqual([textOf(h.render().one('data-memory-notice')), reason().value], ['已钉住，自动流程不会替换或丢弃它。', 'Out of date']);
});
