// Faults found in the team window: shortcuts that acted behind it, depths out of order, a model list without room and the owner's name printed over its words.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { handleAppShortcut, handleMenuCommand, handleTitlebarNavigate } = rendererLoader({}, /\/shortcuts$/)('src/app-commands.ts');
const { allowedEffortsFor } = require('../src/features/agents/routing-seats.ts');
const { choicesFor } = require('../src/features/agents/seats-batch-models.ts');

// A page with one window open, matched by the selectors the app asks.
function page(tag, { modal = false, ariaModal = false } = {}) {
  const matches = part => part === 'dialog:modal' ? tag === 'dialog' && modal : part === '[aria-modal="true"]' ? ariaModal
    : part === '[aria-modal="true"]:not(dialog)' ? ariaModal && tag !== 'dialog' : false;
  return { querySelector: selector => selector.split(', ').some(matches) ? {} : null };
}
function used(document) {
  const calls = [], run = action => calls.push(action);
  const press = (code, more) => {
    const event = { code, ctrlKey: true, target: { closest: () => null }, held: false, preventDefault() { this.held = true; }, stopPropagation() { this.held = true; }, ...more };
    handleAppShortcut(document, event, run);
    return event.held;
  };
  const held = [press('KeyW', { shiftKey: true }), press('Comma'), press('KeyF', { shiftKey: true })];
  handleMenuCommand(document, 'settings', run, () => {});
  handleTitlebarNavigate(document, 'workspace', run);
  return { calls, held };
}

test('no app shortcut, menu command or title-bar button acts behind a window of ours, and the window gets the keys', () => {
  assert.deepEqual(used(page('div', { ariaModal: true })), { calls: [], held: [false, false, false] });
  assert.deepEqual(used(page('dialog', { modal: true })), { calls: [], held: [false, false, false] });
});

test('a panel over one terminal, and no window at all, leave the shortcuts working', () => {
  for (const open of [page('dialog', { ariaModal: true }), page('div')]) {
    assert.deepEqual(used(open), { calls: ['removeProject', 'settings', 'search', 'settings', 'workspace'], held: [true, true, true] });
  }
});

const row = (model, family, efforts) => ({ model, label: model, family, efforts, fast: false, available: true, listed: true });
test('depths stand from the least to the most, for a model missing from the list and for several roles’ models together', () => {
  for (const model of ['gpt-6.9-unlisted', 'agy:gemini-9-unlisted']) {
    const shown = allowedEffortsFor(model, []), order = ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].filter(effort => shown.includes(effort));
    assert.ok(shown.length > 3, model);
    assert.deepEqual(shown, order, model);
  }
  const catalog = [row('gpt-6.2-mini', 'codex', ['high', 'xhigh']), row('claude-haiku-5-5', 'claude', ['low', 'medium'])];
  const working = { developer: { model: 'gpt-6.2-mini', effort: 'high' }, qa: { model: 'claude-haiku-5-5', effort: 'low' } };
  const { efforts } = choicesFor({ catalog, working }, [{ id: 'developer' }, { id: 'qa' }], {});
  assert.deepEqual(efforts, ['low', 'medium', 'high', 'xhigh']);
});

// The layout itself is measured in tests/seats-ui.test.cjs ("drawn: three whole models …"), which runs where a browser is allowed.
test('the model list never gets lower than three models, and in a low column the column scrolls instead of its lists', () => {
  const css = readCss('src/features/agents/seats-dialog.css'), low = '@container seats-column (height < 520px)';
  assertRule(css, '.seats-side > .seats-model-list', { flex: '1 0 0', 'min-height': '132px' });
  assertRule(css, '.seats-work > .seats-column', { container: 'seats-column / size' });
  assert.partialDeepStrictEqual(css.rule('.seats-side > .seats-menu-list', low), { flex: 'none', 'max-height': 'none', overflow: 'visible' });
});

test('a model brought into view stands under its provider’s heading, which stays at the top of the list', () => {
  const css = readCss('src/features/agents/seats-dialog.css'), heading = css.rule('.seats-picker-family > span');
  assert.partialDeepStrictEqual(heading, { position: 'sticky', padding: '4px 8px', 'line-height': '16px' });
  assertRule(css, '.seats-picker-family > .seats-menu-item', { 'scroll-margin-top': '24px' });
});

test('where the owner is one line, the name keeps its width beside the words', () => {
  const css = readCss('src/features/agents/seats-dialog.css'), query = '@media (width < 860px) and (height < 860px), (width >= 860px) and (width < 960px)';
  assertRule(css, '.seats-owner', { 'min-width': '144px' });
  assert.equal(css.rule('.seats-owner .seats-tile-name', query).flex, 'none');
});
