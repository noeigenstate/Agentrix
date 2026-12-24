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
    entries: read('entries', () => ({ entries: state.entries, has_more: hasMore })),
    rules: read('rules', () => ({ rules: state.rules })),
    confirm: write('confirm', input => move(input.entryId, 'verified')),
    lock: write('lock', input => move(input.entryId, 'locked')),
    unlock: write('unlock', input => move(input.entryId, 'verified')),
    invalidate: write('invalidate', input => move(input.entryId, 'invalidated')),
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

test('drafts wait first by task with the ones of no task leading, then the owner’s rules, then what the team follows with flagged and locked entries ahead; history stays folded', async t => {
  const bridge = fakeBridge({ rules: [rule('r1')], entries: [
    entry('d-task-new'), live('v-pitfall', { kind: 'pitfall' }), entry('d-project', { task_id: null, layer: 'team' }),
    live('v-contract', { kind: 'contract' }), live('v-locked', { kind: 'dead_end', state: 'locked', state_evidence: 'owner_lock' }),
    entry('d-other-first', { task_id: 'task-bbbb2222', task: { id: 'task-bbbb2222', title: null } }),
    entry('d-other', { task_id: 'task-bbbb2222', task: { id: 'task-bbbb2222', title: 'Ship the importer' } }),
    live('v-flagged', { kind: 'pitfall', flags: ['anchor_reverted'] }), entry('gone', { state: 'invalidated' }), entry('old', { state: 'superseded' }),
    entry('d-task-old'),
  ] });
  const h = mount(t, {}, bridge.api), view = await h.shown();
  assert.deepEqual(view.all('data-group').map(node => node.props['data-group']), ['waiting', 'rules', 'live', 'history']);
  assert.deepEqual(view.all('data-task').map(node => [node.props['data-task'], within(node).all('data-entry').map(item => item.props['data-entry'])]),
    [['', ['d-project']], ['task-aaaa1111', ['d-task-new', 'd-task-old']], ['task-bbbb2222', ['d-other-first', 'd-other']]]);
  assert.match(within(view.one('data-task', '')).text, /不属于任何任务1没有检查或审查会替你核实这些，只有你能确认。/);
  assert.match(within(view.one('data-task', 'task-aaaa1111')).text, /^任务 task-aaa2/, 'a task main did not name reads by the start of its id');
  assert.match(within(view.one('data-task', 'task-bbbb2222')).text, /^Ship the importer2/, 'a task reads by the title main sent with any of its entries');
  assert.deepEqual(within(view.one('data-group', 'live')).all('data-entry').map(node => node.props['data-entry']), ['v-flagged', 'v-locked', 'v-contract', 'v-pitfall']);
  assert.equal(within(view.one('data-group', 'history')).all('data-entry').length, 0, 'history is folded until asked for');
  assert.deepEqual(view.all('data-jump').map(node => textOf(node)), ['待你确认5', '主人规则1', '已核实4', '历史2']);
  assert.deepEqual(['waiting', 'rules', 'live', 'history'].map(group => textOf(within(view.one('data-group', group)).one('data-count'))), ['5', '1', '4', '2']);
  assert.deepEqual(h.counts.at(-1), 10, 'the tab counts what is current: drafts, live entries and rules in force');
  press(view, 'data-history-toggle');
  assert.deepEqual(within(h.render().one('data-group', 'history')).all('data-entry').map(node => node.props['data-entry']), ['gone', 'old']);
});

test('each kind lays its fields out as labelled rows: a contract its terms as a list and its two sides as paths, a dead end what was tried, why not and so; never a JSON dump', async t => {
  const kinds = {
    decision: { statement: 'Keep one database.', reason: 'One writer.', alternatives: [{ option: 'Two files', rejected_because: 'they drift' }] },
    contract: { subject: 'memory:entries', terms: ['Answers within 1s', 'Never throws'], provider_paths: ['electron/features/memory/**'], consumer_paths: ['src/features/team-memory/**'] },
    constraint: { rule: 'No worktrees.', check: { command: 'node scripts/module-boundaries.cjs' } },
    pitfall: { symptom: 'Tests hang.', cause: 'An open handle.', avoid: 'Close the database.' },
    dead_end: { tried: 'Polling the file.', failed_because: 'Windows locks it.', constraint: 'Use the event.' },
  };
  const bridge = fakeBridge({ entries: Object.entries(kinds).map(([kind, fields]) => entry(kind, { kind, fields })) });
  const view = await mount(t, {}, bridge.api).shown();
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
  assert.deepEqual(view.all('data-entry-kind').map(textOf), ['决定', '接口约定', '约束', '踩过的坑', '走不通的路']);
  assert.doesNotMatch(view.text, /[{}"]|provider_paths|failed_because/, 'no field is shown as raw JSON or by its key');
  assert.equal(textOf(card(view, 'contract').one('data-row', 'paths')), '适用文件src/a.ts', 'the files an entry applies to have their own row');
  assert.equal(card(view, 'contract').one('data-row', 'paths').props.children[1].props.children.type.name, 'PathList', 'each path is its own block');
});

test('an entry says who wrote it, by seat and model, and its state with how it got there', async t => {
  const bridge = fakeBridge({ entries: [
    entry('draft'), live('checked'), live('reviewed', { state_evidence: 'review_pass', events: [proposed(1), promoted('review_pass', 2)] }),
    live('owner', { state_evidence: 'owner_confirm', events: [proposed(1), promoted('owner_confirm', 2)], author: { kind: 'orchestrator', seat: null, model: null } }),
    live('pinned', { state: 'locked', state_evidence: 'owner_lock', events: [proposed(1), promoted('check_pass', 2),
      { from_state: 'verified', to_state: 'locked', actor_kind: 'owner', evidence_kind: 'owner_lock', occurred_at: 3 }] }),
    entry('void', { state: 'invalidated', state_evidence: 'owner_invalidate', events: [proposed(1),
      { from_state: 'draft', to_state: 'invalidated', actor_kind: 'owner', evidence_kind: 'owner_invalidate', occurred_at: 4, note: 'It was wrong.' }] }),
    live('rolled', { state: 'invalidated', state_evidence: 'reverted', events: [proposed(1), promoted('check_pass', 2),
      { from_state: 'verified', to_state: 'invalidated', actor_kind: 'system', evidence_kind: 'reverted', occurred_at: 5, note: null }] }),
    entry('older', { state: 'superseded', state_evidence: 'superseded' }),
  ] });
  const h = mount(t, {}, bridge.api);
  press(await h.shown(), 'data-history-toggle');
  let view = h.render();
  const state = id => textOf(card(view, id).one('data-state-mark')), mark = id => within(card(view, id).one('data-state-mark')).icons[0];
  assert.deepEqual(['draft', 'checked', 'reviewed', 'owner', 'pinned', 'void', 'rolled', 'older'].map(state), ['待核实', '已核实 · 检查通过',
    '已核实 · 异构审查通过', '已核实 · 主人确认', '已钉住 · 检查通过', '已作废 · 主人作废', '已作废 · 提交被回滚', '已被新版本取代']);
  assert.deepEqual(['draft', 'checked', 'pinned', 'void'].map(mark), ['CircleDashed', 'CheckCircle', 'PushPin', 'Prohibit'], 'each state has its own mark, not a colour alone');
  assert.equal(textOf(card(view, 'draft').one('data-author')), '写的人：Developer · GPT-6.2-Sol');
  assert.equal(textOf(card(view, 'owner').one('data-author')), '写的人：总指挥 · 模型未知', 'an author main could not name is said to be unknown');
  for (const id of ['pinned', 'void', 'rolled']) press(card(view, id), 'data-toggle');
  view = h.render();
  assert.equal(textOf(card(view, 'pinned').one('data-row', 'trail')), '状态记录已提出at 1检查通过at 2已钉住at 3');
  assert.equal(textOf(card(view, 'void').one('data-row', 'reason')), '作废原因It was wrong.', 'the owner’s reason is read from the invalidating event');
  assert.equal(textOf(card(view, 'rolled').one('data-row', 'reason')), '作废原因它依据的提交已全部被回滚，Agentrix 自动作废了它。');
  assert.equal(textOf(card(view, 'rolled').one('data-row', 'trail')), '状态记录已提出at 1检查通过at 2已作废 · 提交被回滚at 5');
  assert.equal(textOf(card(view, 'pinned').one('data-row', 'key')), '条目编号key-pinned第 1 版');
});

test('evidence reads in two rows that never mix: what the program verified under a filled seal, what was only claimed under a question mark, each with a count and a sentence when empty', async t => {
  const anchors = [
    { type: 'commit', ref: '0123456789abcdef0123456789abcdef01234567', detail: 'adds the table', proven: true },
    { type: 'file', ref: 'docs/missing.md', detail: null, proven: false }, { type: 'check', ref: 'npm test', detail: 'passed', proven: true, origin: 'program' },
    { type: 'run', ref: 'run-9', proven: false }, { type: 'file', ref: 'src/a.ts', proven: false },
  ];
  const bridge = fakeBridge({ entries: [entry('mixed', { anchors }), entry('bare'), entry('claims', { anchors: anchors.filter(anchor => !anchor.proven) })] });
  const view = await mount(t, {}, bridge.api).shown();
  const row = (id, kind) => within(card(view, id).one('data-row', kind));
  const refs = (id, kind) => row(id, kind).all('data-anchor').map(node => textOf(node));
  assert.deepEqual(refs('mixed', 'proven'), ['Git 提交0123456789adds the table', '检查npm testpassed程序补记']);
  assert.deepEqual(refs('mixed', 'claimed'), ['文件docs/missing.md', '运行run-9', '文件src/a.ts']);
  assert.equal(row('mixed', 'proven').all('title', anchors[0].ref).length, 1, 'a shortened commit keeps its whole id');
  // What the program wrote itself is said in the owner's language; an author's own detail stays as written.
  const written = ['recorded for the task', 'observed pass: node --test a.cjs', 'observed fail: npm run lint', 'observed error: npm test', 'observed by me'];
  const own = await mount(t, {}, fakeBridge({ entries: [entry('own', { anchors: written.map(detail => ({ type: 'check', ref: 'c', detail, proven: true })) })] }).api).shown();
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
  assert.match(row('mixed', 'proven').text, /^程序已核实2Agentrix 自己查到了这些记录。提交和检查是证明；文件和运行只说明出处。/);
  assert.match(row('mixed', 'claimed').text, /^仅为声称3写的人这么说，Agentrix 没有查到对应的记录。/);
  assert.equal(row('bare', 'proven').text, '程序已核实0没有程序核实过的证据。');
  assert.equal(row('bare', 'claimed').text, '仅为声称0没有只凭声称的证据。');
  assert.equal(row('claims', 'proven').text, '程序已核实0没有程序核实过的证据。', 'a draft resting on claims alone says that nothing was verified');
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
    '它依据的提交已全部被回滚，这条可能不再成立。请复核：保留它，或作废它（钉住的要先取消钉住）。');
  assert.equal(textOf(card(view, 'stale').one('data-flag', 'contract_outdated')),
    '正在运行的 Reviewer、Developer 手里还是这条约定的旧版本。它们交回时会被退回一次，按现在这版重新核对。', 'the seats that hold the old version are named once each');
  assert.equal(textOf(card(view, 'stale').one('data-flag', 'later_flag')), '需要你复核（later_flag）。', 'a flag this version does not know is still shown');
  assert.equal(within(card(view, 'reverted').one('data-flag')).icons[0], 'Warning', 'the warning has a mark and words');
  assert.deepEqual(['reverted', 'plain'].map(id => card(view, id).one('data-toggle').props['aria-expanded']), [true, false]);
});

test('each entry action calls its bridge method with the contract’s input and shows its result at once, named as under way, then the list main sent back', async t => {
  const bridge = fakeBridge({ entries: [entry('d1'), live('v1'), live('l1', { state: 'locked' })] });
  const h = mount(t, {}, bridge.api);
  let view = await h.shown();
  for (const id of ['v1', 'l1']) press(card(view, id), 'data-toggle');
  view = h.render();
  assert.deepEqual(['d1', 'v1', 'l1'].map(id => card(view, id).all('data-action').map(node => node.props['data-action'])),
    [['confirm', 'invalidate'], ['lock', 'invalidate'], ['unlock']]);
  assert.match(card(view, 'l1').text, /要作废，先取消钉住。/, 'a locked entry says why it cannot be invalidated');
  const steps = [['d1', 'confirm', 'confirm', '正在确认…', 'verified', '已确认，这条现在在「已核实」里。'],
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

test('invalidating asks for the reason and the confirmation in one step; a refusal shows main’s message on the card and the entry stays as it was', async t => {
  const bridge = fakeBridge({ entries: [entry('d1'), entry('d2')], refuse: { confirm: 'Only a draft is confirmed' } });
  const h = mount(t, {}, bridge.api);
  press(card(await h.shown(), 'd1'), 'data-action', 'invalidate');
  let view = h.render();
  const form = () => card(h.render(), 'd1').one('data-form', 'invalidate');
  assert.equal(writes(bridge).length, 0, '作废… only opens the form');
  assert.match(textOf(form()), /作废原因（必填）.*这一步不能撤回。/);
  assert.equal(card(view, 'd1').one('data-submit').props.disabled, true, 'no reason, no invalidation');
  within(form()).nodes.find(node => node.type === 'textarea').props.onChange(typed('   '));
  assert.equal(card(h.render(), 'd1').one('data-submit').props.disabled, true, 'blank space is not a reason');
  within(form()).nodes.find(node => node.type === 'textarea').props.onChange(typed(' Superseded by the new schema. '));
  // Esc cancels the form and never reaches the dialog, which would close on it.
  let stopped = 0;
  form().props.onKeyDown({ key: 'Escape', stopPropagation: () => { stopped++; } });
  assert.equal(stopped, 1);
  assert.equal(card(h.render(), 'd1').one('data-form'), undefined);
  press(card(h.render(), 'd1'), 'data-action', 'invalidate');
  within(form()).nodes.find(node => node.type === 'textarea').props.onChange(typed(' Superseded by the new schema. '));
  form().props.onSubmit({ preventDefault() {} });
  assert.equal(h.render().one('data-entry', 'd1'), undefined, 'it leaves the waiting group at once');
  await settle();
  view = h.render();
  assert.deepEqual(writes(bridge), [['invalidate', 'p1', { entryId: 'd1', reason: 'Superseded by the new schema.' }]]);
  assert.equal(view.one('data-entry', 'd1'), undefined, 'the invalidated entry left the waiting group');
  assert.equal(textOf(view.one('data-jump', 'tm-history')), '历史1');
  // A refusal: the message main gave, on the card, and no change.
  press(card(view, 'd2'), 'data-action', 'confirm');
  await settle();
  view = h.render();
  assert.equal(textOf(card(view, 'd2').one('data-failure')), '没有完成：Only a draft is confirmed');
  assert.equal(card(view, 'd2').one('data-failure').props.role, 'alert');
  assert.equal(view.one('data-entry', 'd2').props['data-state'], 'draft');
  assert.equal(textOf(view.one('data-memory-notice')), '');
  assert.equal(card(view, 'd2').one('data-action', 'confirm').props.disabled, false, 'the owner can try again');
});

test('a draft that would replace an entry the owner pinned asks for that decision by itself; a write main refuses for the record’s state says why in words', async t => {
  const bridge = fakeBridge({ entries: [entry('d2', { key: 'k', version: 2 }), live('l1', { key: 'k', state: 'locked' }), live('v1')] });
  const locked = { entry_id: 'l1', key: 'k', version: 1, title: 'Entry l1' }, confirm = bridge.api.confirm;
  bridge.api.confirm = (projectId, input) => input.replaceLocked ? confirm(projectId, input)
    : (bridge.calls.push(['confirm', projectId, input]), Promise.resolve({ available: false, reason: 'entry_locked', locked }));
  const h = mount(t, {}, bridge.api);
  press(card(await h.shown(), 'd2'), 'data-action', 'confirm');
  await settle();
  let view = h.render();
  assert.equal(view.one('data-entry', 'd2').props['data-state'], 'draft', 'nothing is replaced on the first answer');
  assert.equal(card(view, 'd2').one('data-failure'), undefined, 'the question is not shown as a failure');
  assert.match(textOf(card(view, 'd2').one('data-form', 'replace')), /^这是你钉住的「Entry l1」（第 1 版）的新版本。确认后它替换旧版本并接过钉住，旧版本移到历史。取消确认并替换$/);
  assert.equal(within(card(view, 'd2').one('data-form', 'replace')).one('data-cancel').props.autoFocus, true, 'the safe answer has the focus');
  press(card(view, 'd2'), 'data-cancel');
  assert.equal(card(h.render(), 'd2').one('data-form'), undefined);
  press(card(h.render(), 'd2'), 'data-action', 'confirm');
  await settle();
  press(card(h.render(), 'd2'), 'data-submit');
  await settle();
  view = h.render();
  assert.deepEqual(writes(bridge), [['confirm', 'p1', { entryId: 'd2' }], ['confirm', 'p1', { entryId: 'd2' }], ['confirm', 'p1', { entryId: 'd2', replaceLocked: true }]]);
  assert.equal(textOf(view.one('data-memory-notice')), '已确认并替换，新版本接过了钉住。');
  // The record changed under the panel: main names the reason, the panel says it in words.
  const refusals = [['lock', 'entry_not_verified', '只有已核实的条目可以钉住。请刷新后再看。'], ['lock', 'unknown_record', '找不到这条记录。请刷新后再看。'],
    ['lock', 'entry_not_locked', '这条现在没有钉住。请刷新后再看。'], ['lock', 'entry_locked', '这条已钉住：先取消钉住，才能作废。'],
    ['lock', 'entry_invalidated', '这条已经作废了。请刷新后再看。'], ['lock', 'stale_rule', '这条规则已经有更新的版本。请刷新后在最新版本上修改。'],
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
  const remote = fakeBridge({ entries: [entry('d1')], ssh: true }), far = mount(t, {}, remote.api), view = await far.shown();
  assert.equal(view.text, '团队记忆保存在这台电脑上，远程（SSH）项目暂时还不能使用。');
  assert.equal(view.all('data-group').length + view.all('data-action').length, 0);
  assert.deepEqual(far.counts, [], 'the tab shows no count for a project whose memory is elsewhere');
  const broken = fakeBridge({ rules: [rule('r1')], refuse: { entries: 'memory.db is locked' } }), half = await mount(t, {}, broken.api).shown();
  assert.equal(textOf(half.one('data-entries-error')), '没有读到团队记忆：memory.db is locked');
  assert.deepEqual(half.all('data-group').map(node => node.props['data-group']), ['rules'], 'no empty state stands in for a list that was not read');
  assert.equal(half.all('data-rule', 'r1').length, 1);
  const norules = fakeBridge({ entries: [entry('d1')], refuse: { rules: "No handler registered for 'memory:rules'" } }), other = await mount(t, {}, norules.api).shown();
  assert.equal(textOf(other.one('data-rules-error')), "没有读到主人规则：No handler registered for 'memory:rules'");
  assert.equal(other.one('data-empty', 'rules'), undefined);
  assert.equal(other.all('data-entry', 'd1').length, 1);
  // A write an SSH project answers as unavailable is a failure in words, never a silent no-op.
  const late = fakeBridge({ entries: [entry('d1')] }), h = mount(t, {}, late.api);
  const ready = await h.shown();
  late.api.confirm = async () => ({ available: false, reason: 'ssh_memory_on_desktop' });
  press(card(ready, 'd1'), 'data-action', 'confirm');
  await settle();
  assert.equal(textOf(card(h.render(), 'd1').one('data-failure')), '没有完成：团队记忆保存在这台电脑上，远程（SSH）项目暂时还不能使用。');
});

test('each empty group says in one sentence what would appear there, and with conductor mode off the panel says roles only use the memory in conductor mode', async t => {
  const h = mount(t, { conductor: false }, fakeBridge().api), first = h.render();
  assert.equal(first.text, '正在读取团队记忆…', 'nothing is claimed before main answers');
  await settle();
  const view = h.render();
  assert.deepEqual(view.all('data-empty').map(node => [node.props['data-empty'], textOf(node)]), [
    ['waiting', '没有等你确认的条目。角色或总指挥提出新的记忆后，会先出现在这里。'],
    ['rules', '还没有主人规则。你写下的规则会交给每个角色，作为必须遵守的红线。'],
    ['live', '还没有已核实的记忆。草稿通过检查、异构审查或由你确认后，会出现在这里。']]);
  assert.deepEqual(view.all('data-jump').map(textOf), ['待你确认0', '主人规则0', '已核实0', '历史0']);
  assert.equal(textOf(view.one('data-mode-note')), '指挥家模式已关闭：这些记忆仍然保留，但角色只在指挥家模式下读取和提出它们。');
  press(view, 'data-history-toggle');
  assert.equal(textOf(h.render().one('data-empty', 'history')), '没有作废或被新版本取代的条目。');
  assert.deepEqual(h.counts.at(-1), 0);
  const on = await mount(t, { conductor: true }, fakeBridge({ entries: [entry('only')] }).api).shown();
  assert.equal(on.one('data-mode-note'), undefined);
  assert.deepEqual(on.all('data-empty').map(node => node.props['data-empty']), ['rules', 'live'], 'one entry: its group has no empty sentence');
});

test('200 entries stay in their groups, fold past the drafts, narrow by kind and say when main held more back; a hidden tab draws nothing and reads again when shown', async t => {
  const kinds = ['contract', 'constraint', 'decision', 'pitfall', 'dead_end'];
  const many = Array.from({ length: 200 }, (_, at) => at < 20 ? entry('d' + at, { task_id: 'task-' + at % 4 }) : live('v' + at, { kind: kinds[at % 5], title: 'T'.repeat(160) }));
  const bridge = fakeBridge({ entries: many, hasMore: true }), h = mount(t, { shown: false }, bridge.api);
  assert.equal(h.render().nodes.length, 0, 'the tab draws nothing while another tab shows');
  await settle();
  h.render();
  assert.deepEqual([h.counts.at(-1), bridge.calls.length], [200, 2], 'it has read once, for the tab’s count');
  h.props.shown = true;
  let view = await h.shown();
  assert.equal(bridge.calls.length, 4, 'showing the tab reads again');
  assert.deepEqual(view.all('data-jump').map(textOf), ['待你确认20', '主人规则0', '已核实180', '历史0']);
  assert.equal(view.all('data-task').length, 4);
  const open = group => within(view.one('data-group', group)).all('data-toggle').filter(node => node.props['aria-expanded']).length;
  assert.deepEqual([open('waiting'), open('live')], [20, 0], 'drafts are open to be read; what is settled is one line each');
  assert.deepEqual(view.all('data-kind-filter').map(textOf), ['全部180', '接口约定36', '约束36', '决定36', '踩过的坑36', '走不通的路36']);
  press(view, 'data-kind-filter', 'pitfall');
  view = h.render();
  assert.equal(within(view.one('data-group', 'live')).all('data-entry').length, 36);
  assert.equal(view.one('data-kind-filter', 'pitfall').props['aria-pressed'], true);
  assert.equal(textOf(view.one('data-more')), '只列出了最新的 200 条，更早的没有显示。');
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
  const bridge = fakeBridge({ rules: [rule('r1')], entries: [entry('d1', { kind: 'contract', fields: { subject: 'S', terms: ['a'], provider_paths: ['src/**'] } }),
    live('v1', { kind: 'dead_end', fields: { tried: 'a', failed_because: 'b', constraint: 'c' }, flags: ['anchor_reverted'] })] });
  const h = mount(t, { language: 'en', conductor: false }, bridge.api), view = await h.shown();
  assert.doesNotMatch(view.text, /[一-鿿]/);
  assert.deepEqual(view.all('data-jump').map(textOf), ['Waiting for you1', 'Owner rules1', 'Verified1', 'History0']);
  assert.match(card(view, 'd1').text, /Written by Developer · GPT-6.2-Sol.*Proven0No evidence that Agentrix verified\..*Claimed only0/);
  assert.equal(textOf(card(view, 'v1').one('data-state-mark')), 'Verified · Check passed');
});

test('the preload sends each team memory call on its channel with the project and the input, and rejects with main’s message', async () => {
  const sent = [];
  let bridge, reply = { ok: true, value: { available: true } };
  loadPreload('electron/preload.cjs', { contextBridge: { exposeInMainWorld: (_name, api) => { bridge = api; } },
    ipcRenderer: { invoke: async (...args) => { sent.push(args); return reply; }, on() {}, send() {}, removeListener() {} } });
  const input = { entryId: 'e1', reason: 'why' }, saved = { ruleId: 'r1', title: 'T', body: 'B', scopePaths: ['src/**'] };
  const calls = [['entries', 'memory:entries', {}], ['rules', 'memory:rules', {}], ['confirm', 'memory:entry-confirm', { entryId: 'e1' }],
    ['lock', 'memory:entry-lock', { entryId: 'e1' }], ['unlock', 'memory:entry-unlock', { entryId: 'e1' }], ['invalidate', 'memory:entry-invalidate', input],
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
  const bridge = fakeBridge({ entries: [entry('d1'), live('v1'), live('c1', { kind: 'constraint' })], rules: [rule('r1')] }), entries = bridge.api.entries;
  bridge.api.entries = projectId => projectId === 'p1' ? entries(projectId) : Promise.resolve({ available: true, entries: [entry('other')], has_more: false });
  const h = mount(t, {}, bridge.api), locked = { entry_id: 'v1', key: 'k', version: 1, title: 'Entry v1' };
  const go = async projectId => { h.props.projectId = projectId; h.render(); await settle(); return h.render(); };
  for (const answer of [{ available: true }, { available: false, reason: 'entry_locked', locked }, new Error('late')]) {
    let release;
    bridge.api.confirm = () => new Promise((resolve, reject) => { release = () => answer instanceof Error ? reject(answer) : resolve(answer); });
    let view = await go('p1');
    press(view, 'data-kind-filter', 'constraint');
    press(card(view, 'd1'), 'data-action', 'invalidate');
    assert.ok(h.render().one('data-form', 'invalidate'));
    press(card(view, 'd1'), 'data-action', 'confirm');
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
    assert.equal(card(view, 'other').one('data-action', 'confirm').props.disabled, false, 'the last project’s action does not hold this one');
    assert.equal((await go('p1')).one('data-kind-filter', '').props['aria-pressed'], true, 'the filter is not carried over');
  }
});

test('a project shown before opens with its own lists as last read, in the first render already, while they are read again', async t => {
  const bridge = fakeBridge({ entries: [entry('d1')] }), entries = bridge.api.entries;
  bridge.api.entries = projectId => projectId === 'p1' ? entries(projectId) : Promise.resolve({ available: true, entries: [entry('other')] });
  const h = mount(t, {}, bridge.api), ids = () => h.render().all('data-entry').map(node => node.props['data-entry']);
  await h.shown(); h.props.projectId = 'p2';
  assert.ok(h.render().one('data-loading'), 'a project never read says that it is read, and shows nothing of the other');
  await settle(); assert.deepEqual(ids(), ['other']);
  bridge.state.entries = [...bridge.state.entries, entry('d2')]; h.props.projectId = 'p1';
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
  const bridge = fakeBridge({ entries: [entry('d1')] }), h = mount(t, {}, bridge.api), old = Promise.withResolvers(), { entries } = bridge.api;
  const state = async () => { await settle(); return h.render().one('data-entry', 'd1').props['data-state']; };
  const view = await h.shown(); bridge.hold = true;
  press(card(view, 'd1'), 'data-action', 'confirm'); press(card(view, 'd1'), 'data-action', 'confirm');
  assert.equal(writes(bridge).length, 1);
  // The owner leaves, comes back (a read main answers late, with what it held before) and leaves again before main took the write.
  const go = projectId => { h.props.projectId = projectId; h.render(); };
  go('p2'); bridge.api.entries = projectId => projectId === 'p1' ? old.promise : entries(projectId);
  go('p1'); go('p2'); bridge.api.entries = projectId => projectId === 'p1' ? new Promise(() => {}) : entries(projectId);
  bridge.release(); await settle(); old.resolve({ available: true, entries: [entry('d1')] }); await settle();
  h.props.projectId = 'p1'; assert.equal(await state(), 'verified');
});

test('the newest read of a project is the one kept, also over one a panel that is gone began', async t => {
  const reads = [], bridge = fakeBridge(), h = mount(t, {}, bridge.api), ids = () => h.render().all('data-entry').map(node => node.props['data-entry']);
  bridge.api.entries = projectId => projectId !== 'p1' ? Promise.resolve({ available: true, entries: [] }) : new Promise(resolve => reads.push(id => resolve({ available: true, entries: [entry(id)] })));
  const go = async projectId => { h.props.projectId = projectId; h.render(); await settle(); };
  h.render(); await settle(); await go('p2'); await go('p1'); assert.equal(reads.length, 2);
  await go('p2'); reads[1]('new'); await settle(); reads[0]('old'); await settle();
  h.props.projectId = 'p1'; assert.deepEqual(ids(), ['new']);
});

test('an action that succeeds on one entry leaves the form open on another, its words included', async t => {
  const bridge = fakeBridge({ entries: [entry('d1'), entry('d2')] }), h = mount(t, {}, bridge.api);
  const reason = () => within(card(h.render(), 'd1').one('data-form', 'invalidate')).nodes.find(node => node.type === 'textarea').props;
  press(card(await h.shown(), 'd1'), 'data-action', 'invalidate'); reason().onChange(typed('Out of date'));
  press(card(h.render(), 'd2'), 'data-action', 'confirm'); await settle();
  assert.deepEqual([textOf(h.render().one('data-memory-notice')), reason().value], ['已确认，这条现在在「已核实」里。', 'Out of date']);
});
