// The pop-up in the last ten seconds before an update installs itself.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const FILE = 'src/features/updates/UpdateCountdown.tsx';
const i18n = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) };
const UpdateCover = () => null;
const ok = async () => ({ ok: true, value: undefined });

function setup(t, { agentrix = {}, document = {}, hooks } = {}) {
  const body = { body: true };
  stubGlobals(t, { window: { agentrix }, document: { body, activeElement: null, querySelectorAll: () => [], ...document }, MutationObserver: class { observe() {} disconnect() {} } });
  const view = hookHarness(FILE, { '@phosphor-icons/react': { CheckCircle: () => null }, './i18n': i18n, 'react-dom': { createPortal: (child, place) => ({ child, place }) },
    './top-window.ts': { useTopWindow: () => body }, './UpdateCover': { UpdateCover } }, hooks);
  stubGlobals(t, {}, () => view.dispose());
  return { view, body };
}

test('the pop-up follows main: it shows while installAt is set, and an answer older than a push changes nothing', async t => {
  let push, answer;
  const { view } = setup(t, { agentrix: { onUpdateState: callback => { push = callback; return () => {}; }, getUpdateState: () => new Promise(resolve => { answer = resolve; }) } });
  const shown = () => view.render('UpdateCountdown').result;
  assert.ok(!shown());
  push({ version: '1.7.6', auto: { installAt: 5000 } });
  assert.deepEqual(shown().props.countdown, { installAt: 5000, version: '1.7.6' });
  const answered = Promise.resolve({ ok: true, value: { version: '1.7.6', auto: { waitingFor: 'idle' } } });
  answer(answered); await answered; await null;
  assert.ok(shown());
  push({ version: '1.7.6', auto: { waitingFor: 'work' } });
  assert.ok(!shown());
});

test('the cover takes the place of the pop-up in one drawing, one for each restart, and goes when main takes the restart back', t => {
  let push;
  const { view } = setup(t, { agentrix: { onUpdateState: callback => { push = callback; return () => {}; }, getUpdateState: () => new Promise(() => {}) } });
  const shown = () => view.render('UpdateCountdown').result, last = { version: '1.7.6', auto: { installAt: 5000 } };
  shown(); push({ ...last, restarting: false });
  assert.equal(shown().props.countdown.installAt, 5000);
  push({ ...last, restarting: true });
  const { renders } = view.render('UpdateCountdown'), [first] = renders;
  assert.deepEqual([renders.length, first.type], [1, UpdateCover]);
  push({ ...last, restarting: true }); assert.equal(shown().key, first.key);
  // Taken back and asked again before the page was drawn: another cover, which tells main again.
  push({ ...last, restarting: false }); push({ ...last, restarting: true }); assert.notEqual(shown().key, first.key);
  push({ version: '1.7.6', auto: { waitingFor: 'work' }, restarting: false }); assert.ok(!shown());
});

test('the choice is told for a moment after the countdown is gone, then the pop-up goes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let push;
  const { view } = setup(t, { agentrix: { onUpdateState: callback => { push = callback; return () => {}; }, getUpdateState: () => new Promise(() => {}) } });
  const shown = () => view.render('UpdateCountdown').result;
  shown(); push({ version: '1.7.6', auto: { installAt: 5000 } });
  shown().props.onChosen('已推迟 2 小时。');
  push({ version: '1.7.6', auto: { waitingFor: 'postponed', until: 9 } });
  assert.equal(shown().props.chosen, '已推迟 2 小时。');
  t.mock.timers.tick(2500);
  assert.ok(!shown());
});

test('one click cancels or puts off by 1, 2, 6 or 12 hours; a second one while main answers does nothing, and a refusal is shown', async t => {
  const calls = [], chosen = [];
  let answer = ok;
  const { view, body } = setup(t, { agentrix: { postponeAutoUpdate: hours => { calls.push(hours); return answer(); }, cancelAutoUpdate: () => { calls.push('cancel'); return answer(); } } });
  const { Choices } = view.load(FILE);
  const portal = () => view.render('PopUp', { countdown: { installAt: Date.now() + 9000, version: '1.7.6' }, chosen: '', onChosen: words => chosen.push(words) }).result;
  const choices = () => elements(portal().child.props.children).find(node => node.type === Choices).props;
  assert.equal(portal().place, body);
  const buttons = () => elements(hookless(Choices, choices())).filter(node => node.type === 'button');
  assert.deepEqual(buttons().map(node => node.props['aria-label'] ?? node.props.children), ['推迟 1 小时', '推迟 2 小时', '推迟 6 小时', '推迟 12 小时', '取消']);
  for (const [index, words] of [[0, '已推迟 1 小时。'], [3, '已推迟 12 小时。'], [4, '已取消，这个版本不会自动安装。']]) {
    const button = buttons()[index];
    button.props.onClick(); button.props.onClick();
    await t.waitFor(() => assert.equal(chosen.at(-1), words));
  }
  assert.deepEqual(calls, [1, 12, 'cancel']);
  answer = async () => ({ ok: false, error: '太晚了' });
  buttons()[4].props.onClick();
  await t.waitFor(() => assert.deepEqual([choices().error, chosen.length], ['太晚了', 3]));

  function hookless(Component, props) {
    const own = hookHarness(FILE, { '@phosphor-icons/react': {}, './i18n': i18n, './top-window.ts': {}, './UpdateCover': {} });
    return own.render(Component.name, props).result;
  }
});

test('it stands inside the window on top: the browser dialog with the focus, else the last one, else a window that keeps Tab, else the page', t => {
  const node = (name, visible = true) => ({ name, checkVisibility: () => visible });
  const settings = node('settings'), agreement = node('agreement'), member = node('member');
  let modals = [settings, agreement], windows = [member], focus = settings;
  const { view, body } = setup(t, { document: { querySelectorAll: selector => selector === 'dialog:modal' ? modals : windows, get activeElement() { return { closest: () => focus }; } } });
  const { topWindow } = view.load('src/features/updates/top-window.ts');
  assert.equal(topWindow(), settings);
  focus = null; assert.equal(topWindow(), agreement);
  modals = []; assert.equal(topWindow(), member);
  windows = [node('hidden', false)]; assert.equal(topWindow(), body);
});

test('a screen reader hears the words once, also when the box is drawn anew in another window, and a press keeps the focus where it is', t => {
  const { view } = setup(t), said = { current: '' }, props = { box: { current: null }, opener: { current: null }, said, words: '将在 10 秒后自动安装' };
  const spoken = result => elements(result).find(node => node.props.role === 'alert').props.children;
  const { renders, result } = view.render('Box', props);
  assert.deepEqual([spoken(renders[0]), spoken(result)], ['', props.words]);
  const again = setup(t).view.render('Box', props).result;
  assert.equal(spoken(again), '');
  let kept = false; again.props.onMouseDown({ preventDefault() { kept = true; } });
  assert.deepEqual([kept, again.props.popover], [true, 'manual']);
});

test('the number changes at each whole second of its own and ends at 0', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { view } = setup(t);
  const left = () => elements(view.render('SecondsLeft', { installAt: 10_500 }).result).find(node => node.type === 'b').props.children;
  assert.equal(left(), 10);
  t.mock.timers.tick(499); assert.equal(left(), 10);
  t.mock.timers.tick(1); assert.equal(left(), 9);
  for (let second = 0; second < 12; second++) { t.mock.timers.tick(1000); left(); }
  assert.equal(left(), 0);
});

test('focus that Tab brought into the pop-up goes back to where it came from once the buttons go', async t => {
  const button = {}, buttons = { contains: node => node === button }, focused = [], opener = { current: { focus: () => focused.push('opener') } };
  const { view } = setup(t, { document: { activeElement: button }, hooks: { useRef: () => ({ current: buttons }) } });
  // The page gives the row its element before the effect runs; here the row's one ref holds it from the start.
  view.render('Choices', { opener, error: '', onCancel() {}, onPostpone() {} });
  view.dispose();
  await t.waitFor(() => assert.deepEqual(focused, ['opener']));
});

test('the line only shrinks through an animation, which the app stops with every other when motion is off', () => {
  const css = readCss('src/features/updates/update-countdown.css');
  assertRule(css, '.update-countdown-line > i', { animation: 'update-countdown-line linear forwards', 'transform-origin': 'left' });
  assert.equal(css.rule('.update-countdown-line > i').transform, undefined);
  assertRule(readCss('src/shared/styles/styles.css'), ':root[data-motion="off"] *', { animation: 'none !important' });
});
