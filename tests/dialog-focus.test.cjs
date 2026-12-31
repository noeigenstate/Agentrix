// The dialog of a stuck member, opened as every other modal dialog is: the conversations behind it are held, and the focus goes back where it was.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const NOW = 1_800_000_000_000;

// The dialog over a window with one member card, which had the focus as it opened.
function stuckDialog(t) {
  const body = {}, given = [], opened = [];
  const shell = { dataset: {}, querySelectorAll: () => [] };
  const card = { isConnected: true, focus() { given.push('card'); document.activeElement = card; } };
  const document = { body, activeElement: card };
  let frames = [];
  stubGlobals(t, { document, requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: () => { frames = []; } });
  const inside = {}, dialog = { open: false, closest: () => shell, contains: node => node === inside,
    showModal() { opened.push('turnsHeld' in shell.dataset); this.open = true; document.activeElement = inside; },
    close() { this.open = false; document.activeElement = body; } };
  const view = hookHarness('src/features/agents/StuckDialog.tsx', { '@phosphor-icons/react': { X: () => null }, './i18n': { t: text => text },
    './AgentCalls': { stopProblem: () => null }, './useRunView.ts': { useRunView: () => ({ view: null }) }, './team-directory.ts': { stuckChange: () => false } }, { useRef: () => ({ current: dialog }) });
  const stuck = { row: { terminalId: 't1', item: { id: 'a', title: 'Task' } }, stuck: { since: NOW - 60_000, reason: 'silent', runId: 'r' } };
  const onClose = () => { assert.equal(dialog.open, false, 'the card is not inert by then'); card.focus(); };
  const draw = () => elements(view.render('StuckDialog', { projectId: 'p', member: { seat: 'qa', name: 'QA' }, stuck, now: NOW, onClose }).result);
  const tree = draw();
  const held = () => { for (let frame = 0; frame < 4; frame++) { const due = frames; frames = []; due.forEach(run => run()); } return 'turnsHeld' in shell.dataset; };
  return { view, tree, draw, dialog, body, document, card, given, opened, held };
}

test('the stuck dialog holds the turns out of sight before it makes the window inert, and lets them go once it is gone', t => {
  const { view, opened, held } = stuckDialog(t);
  assert.deepEqual([opened, held()], [[true], true]);
  view.dispose(); assert.equal(held(), false);
});

test('closed by its button the card takes the focus once; gone on its own, as when the member is no longer stuck, it gives it back too', t => {
  const closed = stuckDialog(t);
  closed.tree.find(node => node.props['aria-label'] === '关闭').props.onClick(); closed.view.dispose();
  assert.deepEqual([closed.given, closed.document.activeElement === closed.card], [['card'], true]);
  const gone = stuckDialog(t);
  gone.document.activeElement = gone.body; gone.view.dispose();
  assert.deepEqual([gone.given, gone.document.activeElement === gone.card], [['card'], true]);
});

test('closed by the browser at a second Esc, the dialog opens again while an action runs and shows its answer; with none running the card is told', async t => {
  const { draw, dialog, opened, given } = stuckDialog(t), answers = [];
  stubGlobals(t, { window: { agentrix: { waitStuckRole: () => new Promise(resolve => answers.push(resolve)) } } });
  const wait = () => draw().find(node => node.type === 'button' && node.props.children === '再等等').props.onClick();
  // No cancel event comes before this close, so nothing could hold it back.
  const browserCloses = () => { const [shown] = draw(); dialog.close(); shown.props.onClose?.(); };
  const refused = wait();
  browserCloses();
  assert.deepEqual([dialog.open, opened, given], [true, [true, true], []], 'open again, and the card not told');
  answers[0]({ ok: false, error: 'refused' }); await refused;
  assert.equal(draw().find(node => node.props.role === 'alert').props.children, 'refused');
  const taken = wait();
  browserCloses();
  answers[1]({ ok: true }); await taken;
  assert.deepEqual([dialog.open, given], [false, ['card']], 'a good answer closes the dialog opened again');

  const rest = stuckDialog(t), [shown] = rest.draw();
  rest.dialog.close(); shown.props.onClose?.();
  assert.deepEqual([rest.dialog.open, rest.opened, rest.given], [false, [true], ['card']], 'with no action running it stays closed');
});
