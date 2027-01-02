const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { readCss } = require('./helpers/css-rules.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

// The views compile on slot hooks (state by call order, effects run at once and undone after each test) so they render without Electron;
// `stubs` stands in for the modules named, the parts these tests do not look at.
let slots = [], cursor = 0;
const cleanups = [];
const hooks = {
  ...React,
  useState: initial => {
    const at = cursor++;
    if (!(at in slots)) slots[at] = typeof initial === 'function' ? initial() : initial;
    return [slots[at], value => { slots[at] = typeof value === 'function' ? value(slots[at]) : value; }];
  },
  useSyncExternalStore: (_subscribe, snapshot) => snapshot(), useRef: current => ({ current }), useMemo: make => make(),
  useCallback: callback => callback, useEffect: run => { const undo = run(); if (typeof undo === 'function') cleanups.push(undo); }, useLayoutEffect() {},
};
const stubs = new Map([['./useRunView.ts', { useRunView: () => ({ view: null }) }]]);
const compiled = new Map();
const resolveFrom = (from, name) => [name, `${name}.ts`, `${name}.tsx`].map(candidate => path.resolve(path.dirname(from), candidate))
  .find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
function load(filename) {
  if (compiled.has(filename)) return compiled.get(filename).exports;
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  compiled.set(filename, mod);
  const original = mod.require.bind(mod);
  mod.require = name => {
    if (name === 'react') return hooks;
    if (stubs.has(name)) return stubs.get(name);
    if (name.endsWith('.css')) return {};
    if (name.endsWith('.json')) return original(name);
    if (name === '@phosphor-icons/react') return new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
    return name.startsWith('.') ? load(resolveFrom(filename, name)) : original(name);
  };
  const options = { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: options }).outputText, filename);
  return mod.exports;
}
const source = relative => load(path.join(__dirname, '../src', relative));

// The ticks the directory asks for: true while its clock runs every second.
const clocks = [];
const splits = source('features/agents/subagent-splits.ts'), realClock = splits.useClock;
splits.useClock = live => { clocks.push(live); return realClock(live); };

const role = (id, name) => ({ id, name, source: 'custom', kind: 'member', enabled: true, duty: '', detail: '', outputs: '' });
const seats = {
  conductor: true, lead: 'lead', currentRoles: null, effective: {}, current: {}, routing: { state: 'trusted' },
  roles: [role('lead', '总指挥'), role('designer', '设计师'), role('qa', '测试'), role('frontend', '前端')],
  catalog: [{ model: 'claude-opus-5[1m]', label: 'Opus 5 (1M)', family: 'claude', efforts: ['high'], fast: false, rank: 3, available: true }],
};
// The routing read the directory asked for last: the directory chains its step on it first, so awaiting it lets that step land.
let read = null;
function stubWindow(t) {
  const previous = ['window', 'document'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const listen = { addEventListener() {}, removeEventListener() {} };
  const agentrix = { routingSeats: () => (read = Promise.resolve(seats)), onRouting: () => () => {} };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { agentrix, ...listen, dispatchEvent: () => true } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { dataset: {}, lang: '' }, ...listen } });
  t.after(() => {
    cleanups.splice(0).forEach(undo => undo());
    for (const [name, value] of previous) if (value) Object.defineProperty(globalThis, name, value); else delete globalThis[name];
  });
  source('shared/i18n.ts').applyLanguage('zh');
}

const NOW = Date.now(), stuck = { since: NOW - 330_000, reason: 'silent', runId: 'run-1' };
const item = (id, seat, patch = {}) => ({ id, state: 'running', role: '执行', title: `Task ${id}`, startedAt: NOW - 90_000, endedAt: null, viewable: true,
  hidden: false, seat, seatSource: 'declared', expected: null, ...patch });
const call = items => ({ agent: 'Claude Code', provider: 'Anthropic', model: 'claude-sonnet-5-5', effort: 'high', fast: false,
  preparing: 0, running: 0, reviewing: 0, tasks: [], items });
const lead = items => ({ id: 't1', title: '终端 1', agent: 'claude', cliActive: true, prompts: [], agentUsage: { model: 'opus', calls: [call(items)] } });

let projects = 0;
async function directory(t, items) {
  stubWindow(t);
  slots = []; clocks.length = 0;
  const { TeamDirectory } = source('features/agents/TeamDirectory.tsx'), terminal = lead(items), id = `display-${++projects}`;
  const html = () => {
    cursor = 0;
    return renderToStaticMarkup(React.createElement(TeamDirectory,
      { project: { id, name: 'P', terminals: [terminal] }, lead: terminal, previewOpen: false, onShowRoom: async () => true }));
  };
  html(); await read;
  return html();
}
const indicator = (html, name) => html.match(new RegExp(`${name}</b><span class="team-member-indicator">(.*?)</span></span><span class="team-member-preview">([^<]*)<`)).slice(1);

test('a stuck member or one waiting for the owner keeps no clock: the stuck card says its whole minutes and the tab does not tick', async t => {
  const html = await directory(t, [item('d', 'designer', { stuck }), item('q', 'qa', { awaiting: true })]);
  assert.deepEqual(indicator(html, '设计师'), ['<span>卡了 5 分钟</span>', '没有动静'], 'stuck: its minutes once, at the right, no running time');
  assert.match(html, /aria-label="设计师，卡住了，已 5 分钟没有动静，/, 'the label, which has no indicator, says them once too');
  assert.deepEqual([...new Set(clocks)], [false], 'nothing in progress runs, so the directory never asks for the every-second clock');
  const { stuckChange } = source('features/agents/team-directory.ts');
  assert.equal(stuckChange({ stuck: { stuck } }, NOW), stuck.since + 6 * 60_000, 'at rest it wakes when the minutes go up');
});

test('a running member’s time ticks and says in its tooltip that it is time taken', async t => {
  const html = await directory(t, [item('d', 'designer', { stuck }), item('f', 'frontend')]);
  assert.match(indicator(html, '前端')[0], /^<time title="用时 (\d+:\d\d)">\1<\/time>$/);
  assert.equal(clocks.at(-1), true);
});

test('the Orchestrator’s idle line names its model by its catalog label, as every member’s does', async t => {
  const html = await directory(t, []);
  assert.equal(indicator(html, '总指挥')[1], '待命 · Opus 5 (1M)');
});

test('a lead that never started wears the mark of its configured model’s program, and its role’s until the team is read', async t => {
  stubWindow(t); slots = [];
  const info = { ...seats, effective: { lead: { model: 'gpt-6.1-sol', effort: 'high' } }, current: null }, { TeamDirectory } = source('features/agents/TeamDirectory.tsx');
  window.agentrix.routingSeats = () => (read = Promise.resolve(info));
  const project = { id: `display-${++projects}`, name: 'P', terminals: [] };
  const draw = () => { cursor = 0; return renderToStaticMarkup(React.createElement(TeamDirectory, { project, previewOpen: false, onShowRoom: async () => true })); };
  const avatar = () => draw().match(/team-member-avatar"[^>]*>(.*?)<\/span>/)[1];
  assert.match(avatar(), /data-icon="GitBranch"/); await read;
  assert.match(avatar(), /agent-brand-codex/);
});

test('in the stuck dialog 再等等 is a secondary button, as tall as the two ends and on the left', t => {
  stubWindow(t);
  const { StuckDialog } = source('features/agents/StuckDialog.tsx');
  const row = { terminalId: 't1', number: 1, call: call([]), item: item('d', 'designer', { stuck }) };
  const html = renderToStaticMarkup(React.createElement(StuckDialog,
    { projectId: 'p', member: { seat: 'designer', name: '设计师', temporary: false }, stuck: { row, stuck }, now: NOW, onClose() {} }));
  assert.match(html, /<div class="dialog-footer"><button type="button" class="button secondary"[^>]*>再等等<\/button><span class="stuck-actions">/);
  assert.match(html, /<dd class="is-bad">没有动静<\/dd><dt>卡了多久<\/dt><dd>5 分钟<\/dd>/, 'its minutes stand on their own line alone');
});

test('the member window takes its height from what it shows, 600px at most, with no fixed height', () => {
  const rule = readCss('src/features/agents/member-window.css').rule('.member-window');
  assert.deepEqual([rule.height, rule['max-height'], rule['grid-template-rows']], [undefined, 'min(600px, 100%)', 'minmax(64px, auto) minmax(min(254px, 100vh - 127px), 1fr)']);
});

const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));
const browserTest = { skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 60000 * timeoutScale };

test('drawn: one step gives a 320px window, many give 600px with the log scrolling, and a short screen keeps it inside the dim', browserTest, async t => {
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const drawn = async steps => {
    await page.setContent(`<!doctype html><html><body><div class="member-window-overlay"><div class="member-window is-single">
      <header class="member-window-head">测试</header><section class="member-window-main"><div class="member-window-top"><div class="member-window-title"><h2>等待确认</h2></div></div>
      <div class="member-window-body"><div class="member-window-log">${'<p>说：正在核对窗口。</p>'.repeat(steps)}</div></div></section></div></div></body></html>`);
    for (const sheet of ['shared/styles/themes.css', 'shared/styles/typography.css', 'shared/styles/styles.css', 'features/agents/member-window.css']) {
      await page.addStyleTag({ path: path.join(__dirname, '../src', sheet) });
    }
    return page.evaluate(() => { const log = document.querySelector('.member-window-log');
      return [Math.round(document.querySelector('.member-window').getBoundingClientRect().height), log.scrollHeight > log.clientHeight]; });
  };
  assert.deepEqual(await drawn(1), [320, false]);
  assert.deepEqual(await drawn(60), [600, true]);
  await page.setViewportSize({ width: 1200, height: 400 });
  assert.deepEqual(await drawn(60), [352, true], 'the 24px dim stays on both sides');
});

test('a copy someone stopped makes no red mark and never speaks over a copy still running; a real failure still does', async t => {
  stubWindow(t);
  const { directoryMembers, leadingRow } = source('features/agents/team-directory.ts');
  const row = (id, patch) => ({ call: call([]), item: item(id, 'frontend', patch) });
  const killed = { reason: 'killed', exitCode: null, detail: '负责人停止了它。' };
  const stopped = row('s', { failure: { ...killed, stoppedBy: 'lead' }, startedAt: NOW - 10_000, endedAt: NOW - 1_000 }), running = row('r', { startedAt: NOW - 60_000 });
  const members = (active, finished = []) => directoryMembers({ roles: seats.roles.slice(1), active, finished, unread: () => true, t: key => key });
  const front = list => list.find(member => member.seat === 'frontend');
  const parallel = front(members([stopped, running]));
  assert.equal(parallel.status, 'working', 'the stopped copy is no failure');
  assert.equal(leadingRow(parallel).item.id, 'r', 'the running copy speaks for the card');
  assert.equal(front(members([], [{ ...stopped, item: { ...stopped.item, endedAt: NOW } }])).status, 'idle', 'an unread stopped run is no red mark');
  assert.equal(front(members([running, row('x', { failure: { ...killed, detail: '进程意外退出。' } })])).status, 'failed', 'a lost process is a failure');
});

test('a failure’s detail never shows a bare internal code: known codes read as words, unknown ones are dropped', t => {
  stubWindow(t);
  const { failureText } = source('features/agents/AgentCalls.tsx');
  assert.equal(failureText({ reason: 'error', exitCode: 1, detail: 'rpc_timeout' }), '出错退出（代码 1） · 模型没有及时回应');
  assert.equal(failureText({ reason: 'unconfirmed', detail: 'some_new_code' }), '未能启动');
  assert.equal(failureText({ reason: 'unconfirmed', detail: 'Codex app-server startup failed (initialize/disconnected)' }), '未能启动');
  assert.equal(failureText({ reason: 'unconfirmed', detail: 'Codex app-server startup failed (initialize/disconnected)：请再试一次。' }), '未能启动 · 请再试一次。');
  assert.deepEqual(['timeout', 'ENOENT', 'ESOMETHING', 'exit code 1', '1', 'oops'].map(detail => failureText({ reason: 'error', detail })),
    ['出错退出 · 等待超时', '出错退出 · 找不到要运行的程序或文件', '出错退出', '出错退出', '出错退出', '出错退出']);
  assert.equal(failureText({ reason: 'no-result', detail: 'Done' }), '没交回结果 · 最后说：Done', 'a role’s own last word stays');
  assert.equal(failureText({ reason: 'scope' }), '改了允许范围外的文件');
  assert.match(failureText({ reason: 'permission', refusal: 'kill_by_name' }), /^未完成：尝试按程序名结束进程/);
  assert.equal(failureText({ reason: 'error', detail: '磁盘已满。' }), '出错退出 · 磁盘已满。', 'main’s own sentence stays');
});

test('a member who handed back with a step open reads as handed back in the waiting colour; one refused without a result stays red', async t => {
  const since = Date.now() + 5000, ended = { state: 'done', endedAt: since };
  const html = await directory(t, [item('d', 'designer', { ...ended, openStep: true }),
    item('q', 'qa', { ...ended, failure: { reason: 'permission', exitCode: 0, refusal: 'git_forbidden' } })]);
  const cardOf = name => html.split('<li ').find(part => part.includes(`${name}</b>`));
  assert.match(cardOf('设计师'), /^class="team-member is-awaiting is-unread"/);
  assert.match(cardOf('设计师'), /team-member-preview">已交回，有一步等确认 · Task d</);
  assert.doesNotMatch(cardOf('设计师'), /待批准|未完成|出错需看/, 'the lead may settle it, so it does not claim the owner must');
  assert.match(cardOf('测试'), /^class="team-member is-failed is-unread"/);
  assert.match(cardOf('测试'), /未完成：尝试执行禁止的 Git 操作 · Task q/);
});

test('the called model’s row says handed back with a step open, without the failure mark', t => {
  stubWindow(t);
  const { callItem } = source('features/agents/AgentCalls.tsx');
  const row = patch => renderToStaticMarkup(callItem({ row: { terminalId: 't1', number: 1, call: call([]), item: item('d', 'designer', { state: 'done', endedAt: NOW, ...patch }) },
    now: NOW, label: false, onOpen() {} }));
  const open = row({ openStep: true });
  assert.match(open, /已交回，有一步等确认/); assert.match(open, /data-icon="HourglassMedium"/); assert.doesNotMatch(open, /is-failed|WarningCircle/);
  assert.match(row({ failure: { reason: 'permission', refusal: 'git_forbidden' } }), /is-failed[^]*<\/svg>[^]*· 未完成：尝试执行禁止的 Git 操作/);
});

test('a card’s menu opens inside the window: above the point near the bottom edge, left of it near the right edge', t => {
  stubWindow(t);
  const { menuSpot } = source('features/agents/TeamDirectory.tsx'), size = { width: 182, height: 120 }, view = { width: 1024, height: 768 };
  assert.deepEqual(menuSpot({ x: 100, y: 200 }, size, view), { x: 100, y: 200 }, 'room below: at the point');
  assert.deepEqual(menuSpot({ x: 100, y: 700 }, size, view), { x: 100, y: 580 }, 'no room below: it opens above the point');
  assert.deepEqual(menuSpot({ x: 1000, y: 60 }, size, { width: 1024, height: 100 }), { x: 834, y: 8 }, 'never past an edge, 8px in');
});

test('each button of the stuck dialog says at once that it is under way, 再等等 included', t => {
  for (const [label, api] of [['再等等', 'waitStuckRole'], ['结束这次任务', 'stopAgent']]) {
    stubWindow(t); window.agentrix[api] = () => new Promise(() => {}); slots = [];
    const { StuckDialog } = source('features/agents/StuckDialog.tsx'), row = { terminalId: 't1', number: 1, call: call([]), item: item('d', 'designer', { stuck }) };
    const buttons = () => { cursor = 0; const found = [], walk = node => { if (Array.isArray(node)) node.forEach(walk); else if (node?.props) { if (node.type === 'button') found.push(node); walk(node.props.children); } };
      walk(StuckDialog({ projectId: 'p', member: { seat: 'designer', name: '设计师' }, stuck: { row, stuck }, now: NOW, onClose() {} })); return found; };
    const at = buttons().findIndex(node => node.props.children === label);
    buttons()[at].props.onClick();
    assert.deepEqual([buttons()[at].props.children, buttons().every(node => node.props.disabled)], ['处理中…', true], label);
  }
});
