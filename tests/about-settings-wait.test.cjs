// 更新与关于: what a downloaded update waits for, putting it off, and when the app last looked for a version.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const FILE = 'src/features/settings/AboutSettings.tsx', MINUTE = 60_000;
const ready = { supported: true, currentVersion: '1.7.5', distribution: 'installed', status: 'ready', version: '1.7.6', percent: 100, error: null,
  channel: 'stable', agreementVersion: '1', agreed: false, checkedAt: null, auto: null };
const t18 = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);

function open(t) {
  const view = hookHarness(FILE, { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './Select': {}, './ReleaseNotes': {}, './BetaAgreementDialog': {},
    './beta-agreement': {}, './i18n': { t: t18, currentLanguage: () => 'zh' } });
  t.after(() => view.dispose());
  return view;
}
function page(t, updates, autoUpdate = true) {
  const view = open(t), nodes = elements(view.render('AboutSettings', { updates, autoUpdate }).result);
  const { PostponeUpdate } = view.load(FILE);
  return { line: nodes.find(node => node.props.role === 'status').props.children, delays: nodes.find(node => node.type === PostponeUpdate), nodes };
}

test('the page says in words what the update waits for, with the delays beside the install button', t => {
  const until = new Date(2026, 11, 30, 2, 30).getTime();
  for (const [auto, words] of [
    [{ installAt: 1 }, /马上自动安装/], [{ waitingFor: 'idle' }, /30 秒内会弹出倒计时/], [{ waitingFor: 'work' }, /工作结束/], [{ waitingFor: 'question' }, /回答完问题/],
    [{ waitingFor: 'unsaved' }, /没保存/], [{ waitingFor: 'dialog' }, /系统窗口关闭/], [{ waitingFor: 'cancelled' }, /已取消/],
    [{ waitingFor: 'postponed', until }, /推迟到 12月30日 02:30/],
  ]) {
    const { line, delays, nodes } = page(t, { ...ready, auto });
    assert.match(line, words); assert.match(line, /v1\.7\.6/);
    assert.equal(delays.props.auto, auto);
    assert.ok(nodes.some(node => node.type === 'button' && node.props.children === '重启并安装更新'));
  }
  assert.equal(page(t, { ...ready, auto: { waitingFor: 'work' } }, false).delays, undefined);
  assert.equal(page(t, { ...ready, autoFailed: true, auto: { waitingFor: 'work' } }).delays, undefined);
});

test('the delays call main, a delay or a cancel can be taken back, and a refusal is shown', async t => {
  const calls = [];
  let answer = { ok: true };
  stubGlobals(t, { window: { agentrix: { postponeAutoUpdate: async hours => { calls.push(hours); return answer; } } } });
  const nodes = (view, auto) => elements(view.render('PostponeUpdate', { auto }).result), buttons = (...args) => nodes(...args).filter(node => node.type === 'button');
  const view = open(t);
  assert.deepEqual(buttons(view, { waitingFor: 'work' }).map(node => node.props.children), ['1 小时', '2 小时', '6 小时', '12 小时']);
  assert.equal(buttons(view, { waitingFor: 'cancelled' }).at(-1).props.children, '恢复自动安装');
  const postponed = buttons(view, { waitingFor: 'postponed', until: 1 });
  assert.equal(postponed.at(-1).props.children, '取消推迟');
  for (const button of postponed) button.props.onClick();
  assert.deepEqual(calls, [1, 2, 6, 12, 0]);
  answer = { ok: false, error: '不行' };
  postponed[0].props.onClick();
  await t.waitFor(() => assert.equal(nodes(view, { waitingFor: 'work' }).find(node => node.props.role === 'alert')?.props.children, '不行'));
});

test('the last look for a version stands beside 当前已是最新版本', t => {
  const checkedAt = new Date(2026, 11, 29, 14, 5).getTime(), small = state => page(t, state).nodes.filter(node => node.type === 'small').map(node => node.props.children);
  assert.ok(small({ ...ready, status: 'current', version: null, checkedAt }).includes('上次检查：12月29日 14:05'));
  assert.ok(!small({ ...ready, status: 'current', version: null }).some(words => /上次检查/.test(words)));
});

test('the page coming on screen looks for a version once the last look is older than 5 minutes', t => {
  let show, checks = 0;
  stubGlobals(t, { IntersectionObserver: class { constructor(callback) { show = isIntersecting => callback([{ isIntersecting }]); } observe() {} disconnect() {} } });
  const view = open(t), root = { current: {} }, render = updates => view.render('useCheckOnOpen', root, updates, () => checks++);
  const current = { ...ready, status: 'current' };
  for (const [updates, visible, expected] of [[{ ...current, checkedAt: Date.now() - 6 * MINUTE }, false, 0], [{ ...current, checkedAt: Date.now() - 6 * MINUTE }, true, 1],
    [{ ...current, checkedAt: Date.now() - 4 * MINUTE }, true, 0], [current, true, 1], [{ ...current, supported: false }, true, 0]]) {
    checks = 0; render(updates); show(visible);
    assert.equal(checks, expected);
  }
});
