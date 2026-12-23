const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const en = require('../electron/locales/en.json');
const { translate } = require('../electron/i18n.cjs');
const retired = require('../electron/features/routing/retired-roles.json');
const defaults = require('../electron/features/routing/role-defaults.json');
const team = require('./fixtures/team-seats.json');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const icons = new Proxy({}, { get: () => () => React.createElement('svg') });
const seats = { names: new Map(), conductor: true, lead: null };
const stands = {
  '@phosphor-icons/react': icons, 'react-dom': { createPortal: node => node, flushSync: run => run() },
  './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) },
  './useSeatNames.ts': { useSeatNames: () => seats.names, useTeam: () => seats }, './TeamMemoryTab': { TeamMemoryTab: () => null },
};
const load = rendererLoader(stands, relative);
const speak = language => load('src/shared/i18n.ts').applyLanguage(language);

const shipped = (role, patch = {}) => ({ ...role, source: 'builtin', kind: role.id === 'orchestrator' ? 'lead' : 'member', enabled: true, fresh: false,
  defaultEnabled: true, defaultFresh: false, locked: [], ...patch });
function dialog(issues, extra = [], patch = {}) {
  const info = { seats: team.seats, roles: [...team.roles.map(role => shipped(role)), ...extra], lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude',
    leads: {}, fresh: [], defaults: team.defaults, template: { roles: {} }, config: null, effective: team.defaults, current: null, currentRoles: null, leadPending: null,
    routing: { layer: 'file', state: 'trusted', remote: false, path: 'routing.json', digest: 'd', actions: [] }, catalog: [], installed: { claude: true, codex: true }, issues, ...patch };
  const { SeatsDialog } = load('src/features/agents/SeatsDialog.tsx');
  return renderToStaticMarkup(React.createElement(SeatsDialog, { info, projectId: 'p', terminalId: 't', onClose() {} }));
}

test('an adjusted seat says so on its duty’s line, so its card is no taller and its neighbours get no empty line', () => {
  speak('zh');
  const html = dialog([{ slot: 'designer', code: 'effort-unsupported', substitute: 'high' }]);
  assert.match(html, /<div class="seats-team-words"><p class="seats-team-duty"[^>]*>[^<]*<\/p><span class="seats-state is-warn"/);
  assert.equal(html.match(/seats-state is-warn/g).length, 1);
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-team-words', { display: 'flex' });
  assertRule(css, '.seats-team-words:has(> .seats-state) > .seats-team-duty', { '-webkit-line-clamp': '1' });
});

test('every retired role’s duty reads in English in the English interface', () => {
  speak('en');
  const roles = Object.entries(retired).map(([id, { name, replacement, definition }]) => shipped({ id, name: name.zh, detail: '', outputs: '',
    duty: definition.zh.description.split('\n')[0], definition: definition.zh, deprecated: { replacement } }));
  const duties = [...dialog([], roles).matchAll(/class="seats-team-duty" title="([^"]*)"/g)].map(match => match[1]);
  assert.equal(duties.length, team.roles.length + roles.length);
  assert.deepEqual(duties.filter(duty => /[一-鿿]/.test(duty)), []);
});

// Entries no count of one reaches (a fixed limit, or the caller has words of its own for one), and one that is being reworded elsewhere.
const NOT_ONE = new Set([
  '{n} 天前', '还原“{name}”的 {count} 处更改？', '{count} 处改动未保存', '专长 {count}', '查看了 {count} 次目录或改动', '最多 {limit} 个字符',
  '样本少：任务不到 {count} 次，不参与排名', '至少选 {n} 个方案做对比。', '结果有随机性，{min}–{max} 次',
  '找到 {file}，但运行 claude --version {seconds} 秒后仍没有结束。', '已启用 {limit} 个角色（上限 {limit}）；停用一个后才能再启用',
  '已创建 {limit} 个项目角色（上限 {limit}）；删除一个后才能新建', '{field}最多可填 {max} 个字符，当前为 {count} 个。', '只列出了最新的 {count} 条，更早的没有显示。',
  'Codex 等了 {seconds} 秒仍没有回应，请重试。', '最多 {max} 个字，现在 {count} 个。', '一条回复最多画 {count} 张图，这张按源码显示',
  '平均输出速率：最近 {samples} 条回复，共 {tokens} token，用时 {seconds} 秒', '{count} 张图片',
  '{count} 行', '展开其余 {count} 行',
]);
// The number itself, then a plural within three words; "in progress" counts nothing.
const PLURAL = /\{(?!name|verb|arm|model|area|place|path|projects)\w+\} (?!(?:more )?in progress)(?:(?!of\b)[a-z-]+ ){0,3}?(?!times\b)[a-z]+s\b|\(s\)/;
const COUNTED = /\{\w+\} ?(?:个|条|处|项|次|张|件|行|步|页|种)/;

test('an English count of one is never followed by a plural', () => {
  const wrong = Object.entries(en).filter(([zh, text]) => COUNTED.test(zh) && !NOT_ONE.has(zh)
    && PLURAL.test(text)).map(([zh, text]) => `${zh} => ${text}`);
  assert.deepEqual(wrong, []);
  assert.equal(translate('en', '1 个文件有更改'), 'Files changed: 1');
});

test('the room redraws only the run a push is about, not the other reports of a long room', () => {
  speak('zh');
  const slots = [], pushed = [], at = minute => new Date(2026, 10, 30, 10, minute).getTime();
  let cursor = 0;
  const same = (a, b) => a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const memo = (make, deps) => { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { value: make(), deps }; return slots[index].value; };
  const hooks = { ...React, useMemo: memo, useRef: value => memo(() => ({ current: value }), []), useEffect: run => { run(); }, useSyncExternalStore: (_, read) => read() };
  const speaker = (seat, runId) => ({ kind: 'agent', role: 'role', seatId: seat, seatName: seat, agent: 'codex', model: null, modelVerified: false, runId });
  const entry = (kind, seat, minute, block) => ({ id: `s:room:${kind}:${block.runId}`,
    roomId: 'r', segmentId: 's', turnId: null, at: at(minute), speaker: speaker(seat, block.runId), blocks: [{ kind, ...block }] });
  const run = (index, state) => entry('dispatch', `seat${index}`, index, { runId: `r${index}`, seat: `seat${index}`, title: 'T', state, readOnly: false, startedAt: at(index), endedAt: null });
  const report = index => entry('handback', `seat${index}`, index, { runId: `r${index}`, summary: '完成。', changedFiles: 0, checks: { passed: 1, failed: 0 }, needsDecision: 0 });
  const before = globalThis.window;
  globalThis.window = { agentrix: { room: { onEntries: listener => { pushed.push(listener); return () => {}; } } } };
  try {
    const { useRoomInserts } = rendererLoader({ ...stands, react: hooks }, relative)('src/features/room/RoomLive.tsx');
    // As the view does, a new error handler on every draw.
    const draw = () => { cursor = 0; return new Map(useRoomInserts('p', 't', () => {}).map(insert => [insert.key, insert.node])); };
    draw();
    pushed[0]({ projectId: 'p', terminalId: 't', entries: [...Array.from({ length: 100 }, (_, index) => report(index)), run(100, 'running')] });
    const first = draw();
    pushed[0]({ projectId: 'p', terminalId: 't', entries: [run(100, 'waiting')] });
    const next = draw(), shallow = (a, b) => Object.keys(a).every(key => Object.is(a[key], b[key]));
    assert.equal(first.size, 101);
    const redrawn = [...next].filter(([key, node]) => node.type.$$typeof !== Symbol.for('react.memo') || !shallow(node.props, first.get(key).props));
    assert.deepEqual(redrawn.map(([key]) => key), ['run:r100']);
  } finally { if (before === undefined) delete globalThis.window; else globalThis.window = before; }
});

const CHINESE = /[一-鿿，。；：、（）]/;
const NOW = new Date(2026, 10, 30, 10, 0).getTime();
const ROLE = { id: 'frontend', name: 'Frontend', source: 'custom', kind: 'member', enabled: true, duty: '', detail: '', outputs: '' };
const TEAM = { conductor: true, lead: 'lead', currentRoles: null, catalog: [], effective: {}, current: {}, routing: { state: 'trusted' }, roles: [ROLE] };
const task = runId => ({ id: 'dispatch:' + runId, state: 'running', role: '执行', title: 'Task ' + runId, startedAt: NOW - 60_000, endedAt: null, viewable: true, hidden: false,
  seat: 'frontend', seatSource: 'declared', expected: null });
const project = items => ({ id: 'p', name: 'P', terminals: [{ id: 't1', title: 'T', agent: 'claude', cliActive: false, prompts: [], agentUsage: { calls: [
  { agent: 'Claude Code', provider: 'Anthropic', model: 'sonnet', effort: 'high', fast: false, preparing: 0, running: 1, reviewing: 0, tasks: [], items }] } }] });

test('the English interface joins and brackets its words with English marks', () => {
  speak('en');
  const titles = html => [...html.matchAll(/class="seats-state is-warn" title="([^"]*)"/g)].map(match => match[1]);
  const [adjusted] = titles(dialog([{ slot: 'designer', code: 'effort-unsupported', substitute: 'high' }, { slot: 'designer', code: 'fast-unsupported', substitute: false }]));
  assert.match(adjusted, /\w; \w/);
  const [unused] = titles(dialog([], [], { catalog: [{ model: team.defaults.designer.model, label: 'M', efforts: ['high'], available: false, reason: 'not installed' }] }));
  assert.match(unused, /^\S.* \(not installed\)$/);
  const { TeamDirectory } = load('src/features/agents/TeamDirectory.tsx'), work = project([task('a')]);
  const labels = [...renderToStaticMarkup(React.createElement(TeamDirectory, { project: work, lead: work.terminals[0], previewOpen: false, onShowRoom() {} }))
    .matchAll(/<button[^>]* aria-label="([^"]*)"/g)].map(match => match[1]);
  assert.ok(labels.some(label => /^Orchestrator[^,]*, \w/.test(label)) && labels.some(label => /, Temporary, \w/.test(label)), labels.join(' | '));
  assert.deepEqual([adjusted, unused, ...labels].filter(words => CHINESE.test(words)), []);
});

test('a built-in role’s settings read in the interface’s language, and a copy starts from the words shown', () => {
  const rows = team.roles.filter(role => defaults[role.id]).map(role => ({ ...shipped(role), definition: defaults[role.id].zh, definitionEnglish: defaults[role.id].en }));
  const { RoleEditor, roleDefinition, copyRole } = load('src/features/agents/RoleEditor.tsx');
  const shown = role => /<textarea[^>]*>([^<]*)</.exec(renderToStaticMarkup(React.createElement(RoleEditor, { id: role.id, existing: role, roles: rows, taken: [], catalog: [], models: {},
    initial: { name: role.name, definition: roleDefinition(role) }, close() {}, save() {} })))[1];
  assert.ok(rows.length > 5);
  speak('en');
  assert.deepEqual(rows.filter(role => CHINESE.test(shown(role))).map(role => role.id), []);
  assert.deepEqual(copyRole('x-copy', { from: rows[1], roles: rows }).definition, rows[1].definitionEnglish);
  // A draft's own role is spread from its parent: its own words stand, whatever the parent's English says.
  assert.equal(roleDefinition({ ...rows[1], source: 'custom', definition: { description: '我的', access: 'read' } }).description, '我的');
  speak('zh');
  assert.deepEqual(rows.filter(role => !CHINESE.test(shown(role))).map(role => role.id), []);
});

// React's rule in small: a component runs again when its own state or store changed, or when it is handed a new element (a memo's with a new prop); `runs`
// counts by name.
function liveRoot(extra) {
  const places = new Map(), runs = {}, same = (a, b) => !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  let at = null, cursor = 0, effects = [], seen = new Set(), hosts = [];
  const slot = make => { const index = cursor++; return at.slots[index] ??= make(); };
  const effect = (run, deps) => { const held = slot(() => ({})); if (!deps || !same(deps, held.deps)) effects.push(() => { held.off?.(); held.deps = deps; held.off = run(); }); };
  const memoised = type => type?.$$typeof === Symbol.for('react.memo'), shallow = (a, b) => Object.keys({ ...a, ...b }).every(key => Object.is(a[key], b[key]));
  const hooks = { ...React, useContext: context => context._currentValue, useCallback: (run, deps) => hooks.useMemo(() => run, deps), useEffect: effect, useLayoutEffect: effect, useRef: initial => slot(() => ({ current: initial })),
    useMemo(make, deps) { const held = slot(() => ({})); if (!same(deps, held.deps)) Object.assign(held, { value: make(), deps }); return held.value; },
    useState(initial) {
      const place = at, held = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [held.value, next => { const value = typeof next === 'function' ? next(held.value) : next; if (!Object.is(value, held.value)) { held.value = value; place.dirty = true; } }];
    },
    useSyncExternalStore(subscribe, read) {
      const place = at, held = slot(() => ({}));
      if (held.from !== subscribe) { held.off?.(); held.from = subscribe; held.off = subscribe(() => { if (!Object.is(read(), held.value)) place.dirty = true; }); }
      return held.value = read();
    } };
  const visit = (node, where) => {
    if (Array.isArray(node)) return node.forEach((child, index) => visit(child, where + '/' + (child?.key ?? index)));
    if (!node?.props) return;
    const memo = memoised(node.type), type = memo ? node.type.type : node.type, key = where + '/' + (type.name ?? String(type));
    if (typeof type !== 'function') {
      hosts.push(node);
      if (node.props.ref) node.props.ref.current ??= { scrollTop: 0, scrollHeight: 0, clientHeight: 0, querySelector: () => null, querySelectorAll: () => [] };
      return visit(node.props.children, key);
    }
    seen.add(key);
    if (!places.has(key)) places.set(key, { slots: [] });
    const place = places.get(key);
    if (place.dirty || place.node !== node && !(memo && place.node && shallow(place.node.props, node.props))) {
      Object.assign(place, { node, dirty: false }); at = place; cursor = 0;
      place.output = type(node.props); runs[type.name] = (runs[type.name] ?? 0) + 1;
    }
    visit(place.output, key);
  };
  const release = place => place.slots.forEach(held => held?.off?.());
  const draw = root => {
    do {
      seen = new Set(); effects = []; hosts = []; visit(root, '');
      for (const [key, place] of places) if (!seen.has(key)) { release(place); places.delete(key); }
      effects.forEach(run => run());
    } while ([...places.values()].some(place => place.dirty));
    return hosts;
  };
  return { load: rendererLoader({ ...stands, ...extra, react: hooks }, relative), draw, dispose: () => places.forEach(release),
    // What ran while `act` was drawn.
    ran(root, act) { const before = { ...runs }; act(); draw(root); return name => (runs[name] ?? 0) - (before[name] ?? 0); } };
}
const answered = async () => { for (let turn = 0; turn < 20; turn++) await null; };

test('a second passing in the member window redraws its times, not its steps or the roles’ talk', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  stubGlobals(t, { window: { agentrix: { routingSeats: async () => TEAM, onRouting: () => () => {} } } }, () => root.dispose());
  const steps = Array.from({ length: 200 }, (_, index) => ({ id: 's' + index, at: NOW - 50_000 + index, endedAt: null, act: 'read', phase: 'learn', status: 'done', count: 1, items: ['a.ts'] }));
  const progress = { phases: [{ phase: 'learn', state: 'now', visits: 1, steps: 200 }], stretches: [{ phase: 'learn', visit: 1, from: 0, to: 199 }], current: 'learn', counts: [] };
  const view = { runId: 'a', seat: 'frontend', title: 'Task a', agent: 'claude', state: 'running', startedAt: NOW - 60_000, endedAt: null, steps, progress };
  const read = { view, loaded: true }, talk = Array.from({ length: 20 }, (_, index) => ({ key: 'k' + index, at: NOW - 40_000 }));
  const root = liveRoot({ './useRunView.ts': { useRunView: () => read }, './RoomTalk': { useRunTalk: () => talk, RoomTalkMessage: function RoomTalkMessage() { return null; } }, './feed-parts': {} });
  root.load('src/shared/i18n.ts').applyLanguage('zh');
  const work = project([task('a'), task('b')]), { MemberWindow } = root.load('src/features/agents/MemberWindow.tsx');
  const element = React.createElement(MemberWindow, { project: work, lead: work.terminals[0], request: { projectId: 'p', seat: 'frontend' }, onClose() {}, onMention() {} });
  const times = () => root.draw(element).filter(node => node.type === 'time' && /^\d+:\d\d$/.test(node.props.children) && node.props.children.startsWith('1:')).map(node => node.props.children);
  root.draw(element); await answered();
  assert.deepEqual(times(), ['1:00', '1:00', '1:00']);
  const ran = root.ran(element, () => t.mock.timers.tick(1000));
  assert.deepEqual(times(), ['1:01', '1:01', '1:01']);
  assert.deepEqual(['MemberWindow', 'StepRow', 'RoomTalkMessage'].map(ran), [0, 0, 0]);
});

test('typing why a memory entry is invalidated redraws its card alone, and the other cards still work', async t => {
  const entry = index => ({ id: 'e' + index, key: 'k' + index, version: 1, kind: 'decision', state: 'draft', task_id: 'task', title: 'E' + index, fields: { statement: 'S', reason: 'R' },
    paths: [], author: { kind: 'role', seat: 'developer', model: 'opus' }, created_at: NOW, anchors: [], events: [] });
  const rule = index => ({ id: 'r' + index, key: 'r' + index, version: 1, status: 'active', scopePaths: [], title: 'R' + index, body: 'B', createdAt: NOW, confirmedAt: NOW });
  const many = (count, make) => Array.from({ length: count }, (_, index) => make(index));
  const teamMemory = { entries: async () => ({ available: true, entries: many(60, entry) }), rules: async () => ({ available: true, rules: many(20, rule) }) };
  stubGlobals(t, { window: { agentrix: { teamMemory } } }, () => root.dispose());
  const root = liveRoot({}), { TeamMemoryTab } = root.load('src/features/team-memory/TeamMemoryTab.tsx');
  const element = React.createElement(TeamMemoryTab, { projectId: 'p', shown: true, conductor: true, seatName: seat => seat, onCount() {} });
  const find = (name, value) => root.draw(element).filter(node => value === undefined ? node.props[name] !== undefined : node.props[name] === value);
  root.draw(element); await answered();
  const field = () => root.draw(element).find(node => node.type === 'textarea');
  const cards = ran => [ran('MemoryEntryCard'), ran('RuleCard')];
  assert.equal(find('data-entry').length, 60);
  find('data-action', 'invalidate')[0].props.onClick(); root.draw(element);
  assert.deepEqual(cards(root.ran(element, () => field().props.onChange({ target: { value: '过' } }))), [1, 0]);
  assert.deepEqual(cards(root.ran(element, () => field().props.onChange({ target: { value: '过时' } }))), [1, 0]);
  assert.deepEqual([field().props.value, find('data-submit')[0].props.disabled], ['过时', false]);
  // A card kept from before the typing still folds, and leaves the words typed.
  find('data-toggle')[5].props.onClick();
  assert.deepEqual([find('data-toggle')[5].props['aria-expanded'], field().props.value], [false, '过时']);
  find('data-action', 'revoke')[0].props.onClick(); root.draw(element);
  assert.deepEqual(cards(root.ran(element, () => field().props.onChange({ target: { value: '过' } }))), [0, 1]);
});

test('a Git status that says the same stays the same object, so the file marks are not worked out again', async t => {
  const file = path => ({ path, index: '.', worktree: 'M', originalPath: null, submodule: false, conflict: false, untracked: false });
  const status = () => ({ repository: true, branch: 'main', head: 'h', detached: false, unborn: false, upstream: null, ahead: null, behind: null, total: 5000, staged: 0, unstaged: 5000,
    conflicts: 0, truncated: false, files: Array.from({ length: 5000 }, (_, index) => file('src/' + index)) });
  let answer = status();
  stubGlobals(t, { window: { agentrix: { gitStatus: async () => ({ ok: true, value: answer }) } } }, () => h.dispose());
  const h = hookHarness('src/features/git/useGitStatus.ts'), draw = revision => h.render('useGitStatus', 'p', true, revision).result.status;
  const poll = async revision => { draw(revision); await answered(); return draw(revision); };
  const first = await poll(0);
  answer = status();
  assert.ok(await poll(1) === first);
  answer = status(); answer.files[4999].worktree = 'D';
  assert.ok(await poll(2) === answer);
  answer = { ...status(), head: 'next' };
  assert.equal((await poll(3)).head, 'next');
  answer = { repository: false, files: [] };
  assert.equal((await poll(4)).repository, false);
});

// The page's <html lang>, which applyLanguage writes; whoever watches it hears of it, as a MutationObserver does.
function languagePage() {
  const watching = new Set();
  let lang = '';
  return { MutationObserver: class { constructor(hear) { this.hear = hear; } observe(node, options) { if (options.attributeFilter?.includes('lang')) watching.add(this.hear); }
    disconnect() { watching.delete(this.hear); } },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    document: { getElementById: () => null, documentElement: { dataset: {}, get lang() { return lang; }, set lang(next) { lang = next; watching.forEach(hear => hear()); } } } };
}
// Every word and tooltip on the page, without the names and words the fixtures hold.
const wordsOf = hosts => hosts.flatMap(({ props }) => [props.title, props['aria-label'], props.children].flat(9).filter(word => typeof word === 'string' && word.trim()));
const SPOKEN = { kind: 'agent', role: 'role', seatId: 'x-shop', seatName: 'Shop', agent: 'codex', model: null, modelVerified: false };
const said = (id, blocks, more) => ({ id, roomId: 'r', segmentId: 's', turnId: null, at: NOW, blocks, ...more });
const failed = id => said(id, [{ kind: 'text', text: 'hello' }], { speaker: { kind: 'owner' }, targets: [{ seat: 'x-shop' }], deliveries: [{ target: { seat: 'x-shop' }, status: 'failed' }] });
const dispatched = state => said('s:room:run', [{ kind: 'dispatch', runId: 'r1', seat: 'x-shop', title: 'T', state, readOnly: false, startedAt: NOW, endedAt: null }], { speaker: { ...SPOKEN, runId: 'r1' } });

test('a new language redraws what the room shows, both ways, though its view hands it nothing new; a push still redraws one item', async t => {
  let push;
  const room = { onEntries: listener => { push = listener; return () => {}; }, withdraw: async () => ({ ok: true }),
    send: async (projectId, terminalId, { messageId }) => ({ ok: true, value: { messageId, deliveries: [{ target: { seat: 'x-shop' }, status: 'waiting' }] } }) };
  const page = languagePage();
  stubGlobals(t, { ...page, window: Object.assign(new EventTarget(), { agentrix: { room, onRunSteps: () => () => {} } }) }, () => root.dispose());
  const root = liveRoot({}), i18n = root.load('src/shared/i18n.ts'), { RoomLiveSource } = root.load('src/features/room/RoomLive.tsx');
  i18n.applyLanguage('zh');
  // As the session's view mounts it: skipped while its props stay the same.
  const Source = React.memo(RoomLiveSource), props = { projectId: 'p', terminalId: 't', resend: { recorded: new Map(), send() {} }, onError() {}, onInserts: next => { inserts = next; } };
  let inserts = [];
  const source = React.createElement(Source, props), whole = { type: 'main', props: {} };
  // The source hands its items over in an effect, and the feed draws them after it.
  const feed = () => { whole.props = { children: [source, inserts.map(insert => ({ ...insert.node, key: insert.key }))] }; return root.draw(whole); };
  const words = () => { feed(); return wordsOf(feed()); };
  words();
  push({ projectId: 'p', terminalId: 't', entries: [failed('s:room:m1'), dispatched('running')] });
  await root.load('src/features/reading/room-mentions.ts').sendToRoom({ projectId: 'p', terminalId: 't', messageId: 'm2', text: 'later', targets: [{ seat: 'x-shop', name: 'Shop', running: [] }] });
  const chinese = words();
  for (const word of ['重新发送', '撤回', '正在处理', '你']) assert.ok(chinese.includes(word), `${word} in ${chinese.join(' | ')}`);
  i18n.applyLanguage('en');
  const english = words();
  assert.ok(english.includes('Send again') || english.includes('Resend'), english.join(' | '));
  assert.deepEqual(english.filter(word => CHINESE.test(word)), []);
  i18n.applyLanguage('zh');
  assert.deepEqual(words(), chinese);
  const ran = root.ran(whole, () => { push({ projectId: 'p', terminalId: 't', entries: [dispatched('waiting')] }); feed(); feed(); });
  assert.equal(ran('LiveItemBody'), 1);
});

test('a new language redraws the earlier conversations, their receipts and their button', t => {
  const group = { segment: { id: 's', agent: 'claude', speaker: { ...SPOKEN, role: 'lead', seatId: 'lead' } }, entries: [failed('m1')], switchAfter: null };
  const room = { groups: [group], more() {}, loading: false, done: false, pages: 1 };
  stubGlobals(t, { ...languagePage(), addEventListener() {}, removeEventListener() {}, window: Object.assign(new EventTarget(), { agentrix: { room: {} } }) }, () => root.dispose());
  const root = liveRoot({ './useRoomHistory': { ROOM_PAGE: 20, useRoomHistory: () => room } }), i18n = root.load('src/shared/i18n.ts');
  i18n.applyLanguage('zh');
  const { RoomHistory } = root.load('src/features/room/RoomHistory.tsx');
  const element = React.createElement(React.memo(RoomHistory), { projectId: 'p', terminalId: 't', session: null, scroller: { current: null }, onError() {} });
  const words = () => wordsOf(root.draw(element)), chinese = words();
  for (const word of ['显示更早的对话', '未送达', '你']) assert.ok(chinese.includes(word), `${word} in ${chinese.join(' | ')}`);
  i18n.applyLanguage('en');
  assert.deepEqual(words().filter(word => CHINESE.test(word)), []);
  i18n.applyLanguage('zh');
  assert.deepEqual(words(), chinese);
});

test('the team memory’s cards and its reason to show none, and the member window, follow a new language', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  const entry = { id: 'e', key: 'k', version: 1, kind: 'decision', state: 'draft', task_id: null, title: 'E', fields: { statement: 'S', reason: 'R', alternatives: [{ option: 'Overlay', rejected_because: 'Covers it' }] },
    paths: [], author: { kind: 'role', seat: 'developer', model: 'opus' }, created_at: NOW, anchors: [], events: [] };
  const off = { available: false, reason: 'remote' }, api = projectId => projectId === 'p' ? { available: true, entries: [entry], rules: [] } : off;
  stubGlobals(t, { ...languagePage(), window: { agentrix: { teamMemory: { entries: async id => api(id), rules: async id => api(id) }, routingSeats: async () => TEAM, onRouting: () => () => {} } } }, () => root.dispose());
  const root = liveRoot({ './TeamMemoryTab': undefined, './useRunView.ts': { useRunView: () => ({ view: null, loaded: true }) }, './feed-parts': {}, './RoomTalk': { useRunTalk: () => [], RoomTalkMessage: () => null } });
  const i18n = root.load('src/shared/i18n.ts'), { TeamMemoryTab } = root.load('src/features/team-memory/TeamMemoryTab.tsx'), { MemberWindow } = root.load('src/features/agents/MemberWindow.tsx');
  const work = project([task('a'), task('b')]), seatName = seat => seat, noop = () => {};
  const tab = projectId => React.createElement(TeamMemoryTab, { key: projectId, projectId, shown: true, conductor: true, seatName, onCount: noop });
  // Their parents draw them again with the project's card, which is handed the language.
  const view = () => [tab('p'), tab('ssh'), React.createElement(MemberWindow, { key: 'm', project: work, lead: work.terminals[0], request: { projectId: 'p', seat: 'frontend' }, onClose: noop, onMention: noop })];
  i18n.applyLanguage('zh'); root.draw(view()); await answered();
  const chinese = wordsOf(root.draw(view()));
  assert.ok(chinese.includes('Overlay：没选，因为Covers it'), chinese.join(' | '));
  i18n.applyLanguage('en');
  const english = wordsOf(root.draw(view()));
  assert.deepEqual(english.filter(word => CHINESE.test(word)), []);
  assert.ok(english.includes('Overlay (rejected). Reason: Covers it'), english.join(' | '));
  i18n.applyLanguage('zh');
  assert.deepEqual(wordsOf(root.draw(view())), chinese);
});

test('the commit pages’ buttons show only when there is a page to go to', async t => {
  let commits = [], nextOffset = null;
  stubGlobals(t, { window: { agentrix: { gitHistory: async () => ({ ok: true, value: { commits, nextOffset } }) } } }, () => root.dispose());
  const root = liveRoot({}), { GitPanel } = root.load('src/features/git/GitPanel.tsx');
  const status = { repository: true, branch: 'main', head: 'h', upstream: null, ahead: null, total: 0, files: [] };
  const panel = revision => React.createElement(GitPanel, { projectId: 'p', status, error: '', loading: false, revision, onRefresh() {}, onOpen() {} });
  const pages = async revision => { const element = panel(revision); root.draw(element); await answered(); return root.draw(element).filter(node => node.props.className === 'git-history-pages').length; };
  assert.equal(await pages(0), 0);
  commits = [{ hash: 'a'.repeat(40), subject: 'One', author: 'A', date: '2026-11-30', parents: [], refs: '' }];
  assert.equal(await pages(1), 0);
  nextOffset = 40;
  assert.equal(await pages(2), 1);
});

test('English fits its rows: the stuck dialog’s three buttons, a library card’s three, and the routing header at 1024px', () => {
  assertRule(readCss('src/features/agents/team-directory.css'), '.settings-dialog.stuck-dialog', { width: 'min(496px, calc(100vw - 32px))' });
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-library-grid', { 'grid-template-columns': 'repeat(auto-fit, minmax(284px, 1fr))' });
  assert.equal(css.rule('.seats-scope-path:lang(en)', '@media (max-width: 1340px)').display, 'none');
  assert.equal(css.rule('.seats-template-note:lang(en)', '@media (max-width: 1200px)').display, 'none');
  assert.equal(css.rule('.seats-reset-word:lang(en)', '@media (max-width: 1200px)').position, 'absolute');
  speak('en');
  // What the narrow header leaves out stays in a tooltip.
  assert.match(dialog([]), /title="[^"]*\.agentrix\/routing\.json"[\s\S]*title="New projects use this template by default"[\s\S]*title="Restore defaults"/);
  assert.deepEqual(Object.values(en).filter(text => /colour/i.test(text)), []);
});
