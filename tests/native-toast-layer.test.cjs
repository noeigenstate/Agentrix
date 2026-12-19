const test = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');

const panel = readCss('src/features/native-session/native-panel.css'), reading = readCss('src/features/reading/reading.css');
const layer = (sheet, selector) => Number(sheet.rule(selector)['z-index']);
const view = layer(reading, '.reading-view'), list = layer(reading, '.reading-commands.dropdown');

// The role's note is the conversation view's sibling, so no z-index inside the view lifts the @ list over it: the note goes under the whole view.
test('the first role’s note lies over the conversation, and under it while the @ list is open', () => {
  assert.ok(layer(panel, '.native-toast') > view, 'no list: the note is seen');
  assert.ok(layer(panel, '.terminal-split-body:has(.reading-composer > .reading-commands) > .native-toast') < view, 'the list is open: the note is under it');
});

test('inside the conversation the @ list lies over its notes and the result window', () => {
  for (const selector of ['.native-toast', '.native-panel-scrim']) assert.ok(list > layer(panel, selector), selector);
});
