const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// The notice of high system usage, driven by the state main pushes; no timer runs by itself.
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const icon = () => null;
const load = (waiting = {}, patch = {}) => ({ reason: 'memory', freePercent: 8, waiting: { roles: 0, conversations: 0, lab: 0, ...waiting }, ...patch });

function mount(t, asked = new Promise(() => {})) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let push;
  const off = t.mock.fn(), onState = t.mock.fn(callback => { push = callback; return off; });
  stubGlobals(t, { window: { agentrix: { onState, getState: () => asked } } });
  const view = hookHarness('src/features/resources/SystemLoadNotice.tsx', { '@phosphor-icons/react': { Info: icon, X: icon }, './i18n': { t: fill },
    './keep-unchanged.ts': require('../src/shared/keep-unchanged.ts') });
  t.after(() => view.dispose());
  const draw = () => {
    const nodes = elements(view.render('SystemLoadNotice').result), toast = nodes.find(node => /\bnotice-toast\b/.test(node.props.className));
    return { toast, shown: toast ? elements(toast).find(node => node.type === 'span').props.children : null,
      said: nodes.find(node => node.props.role === 'status').props.children, close: nodes.find(node => node.props.label === '关闭提示')?.props.onClick };
  };
  draw();
  return { draw, off, onState, view, say(systemLoad) { push({ projects: [], systemLoad }); return draw(); }, pass(ms) { t.mock.timers.tick(ms); return draw(); } };
}

test('what waits is told at once with what is short, stays while it waits and leaves by itself', t => {
  const notice = mount(t);
  assert.equal(notice.draw().shown, null);
  assert.equal(notice.say(load({ roles: 3 })).shown, '系统占用过高（内存剩余 8%），3 个角色正在等待，资源够了会自动开始。');
  assert.equal(notice.pass(600000).shown, '系统占用过高（内存剩余 8%），3 个角色正在等待，资源够了会自动开始。');
  assert.equal(notice.say(load({ roles: 1, conversations: 2, lab: 4 }, { reason: 'cpu', freePercent: 9.7 })).shown,
    '系统占用过高（处理器剩余 9%），1 个角色、2 个对话、4 个实验正在等待，资源够了会自动开始。');
  assert.equal(notice.say(null).shown, null);
  assert.equal(notice.say(undefined).shown, null, 'a state without the field');
});

test('high usage with nothing waiting is told only after ten seconds in a row', t => {
  const notice = mount(t);
  notice.say(load());
  assert.equal(notice.pass(9999).shown, null);
  notice.say(null); notice.say(load());
  assert.equal(notice.pass(9999).shown, null, 'a new spell counts from its own start');
  notice.say(load({}, { freePercent: 5 }));
  assert.equal(notice.pass(1).shown, '系统占用过高（内存剩余 5%）', 'a new number does not start the count again');
});

test('closed stays closed while the numbers change and when usage stays high, until a new wait starts', t => {
  const notice = mount(t);
  notice.say(load({ roles: 2 })).close();
  assert.equal(notice.draw().shown, null);
  assert.equal(notice.say(load({ roles: 5, lab: 1 })).shown, null);
  notice.say(load());
  assert.equal(notice.pass(10000).shown, null);
  assert.match(notice.say(load({ conversations: 1 })).shown, /1 个对话正在等待/);
});

test('a screen reader hears it once: the words of the live region hold no number, and the toast is no live region and takes no focus', t => {
  const notice = mount(t);
  assert.equal(notice.draw().said, '');
  const first = notice.say(load({ roles: 3 })), later = notice.say(load({ roles: 1, lab: 2 }, { freePercent: 4 }));
  assert.equal(first.said, '系统占用过高，有任务正在等待，资源够了会自动开始。');
  assert.equal(later.said, first.said);
  assert.notEqual(later.shown, first.shown);
  assert.ok(![later.toast, ...elements(later.toast)].some(({ props }) => props.role || props['aria-live'] || props.autoFocus));
  later.close();
  assert.equal(notice.draw().said, '');
});

const answer = () => Promise.resolve({ ok: true, value: { systemLoad: load({ roles: 1 }) } });

test('it reads the state it opened on and lets go when it leaves', async t => {
  const asked = answer();
  const opened = mount(t, asked);
  await asked;
  assert.match(opened.draw().shown, /1 个角色正在等待/);
  assert.equal(opened.onState.mock.callCount(), 1);
  opened.view.dispose();
  assert.equal(opened.off.mock.callCount(), 1);
});

test('a push beats the older answer that comes after it', async t => {
  const asked = answer(), pushed = mount(t, asked);
  pushed.say(null);
  await asked;
  assert.equal(pushed.draw().shown, null);
});
