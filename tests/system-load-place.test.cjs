const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const styles = readCss('src/shared/styles/styles.css'), css = readCss('src/features/resources/system-load-notice.css');
const NOTICE = '.notice-toast.system-load-notice', px = value => parseFloat(value);

test('the system usage notice stands in the empty stretch of the title bar, between the tabs and the window buttons', () => {
  assertRule(styles, '.titlebar-space', { 'anchor-name': '--titlebar-space' });
  const place = css.rule(NOTICE);
  assert.equal(place.bottom, 'auto', 'not above the message box, where the other messages stand');
  assert.match(place.left, /anchor\(--titlebar-space left, .+\)/);
  assert.match(place.right, /anchor\(--titlebar-space right, .+\)/);
  // macOS draws its tabs itself, over the stretch; the English ones are the longest and end at 323px, measured in the window.
  assert.ok(px(/^max\((\d+px),/.exec(place.left)[1]) > 323);
  assert.deepEqual([place.width, place['margin-inline'], place['max-width']], ['fit-content', 'auto', 'none']);
});

test('at its highest it ends above the first button under the title bar', () => {
  const place = css.rule(NOTICE), words = css.rule('.system-load-notice > span'), borders = 2;
  assert.equal(place.padding.split(' ')[0], '0');
  assert.ok(px(place.top) + px(place['min-height']) <= px(styles.rule('.titlebar').height), 'one or two lines stay in the bar');
  const seats = readCss('src/features/agents/seats-dialog.css');
  const firstButton = px(seats.rule('.seats-overlay').padding) + px(seats.rule('.seats-head').padding);
  assert.ok(px(place.top) + borders + Number(words['-webkit-line-clamp']) * px(words['line-height']) <= firstButton);
});

test('the other messages keep their place, and the pop-up before an update does not climb to this notice', () => {
  assertRule(styles, '.notice-toast', { right: 'max(12px, anchor(--chat-input right, 22px))', 'anchor-name': '--raised, --notice',
    bottom: 'clamp(16px, calc(anchor(--conversation-end bottom, 0px) + 56px), calc(100vh - 120px))' });
  assertRule(css, NOTICE, { 'anchor-name': '--raised' });
});
