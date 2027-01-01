// Keyboard focus on the overview: Tab passes over what a small card's conversation hides, the conversation shows a ring when Tab reaches it,
// and the routing key's rows that are not in effect keep readable ink.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss } = require('./helpers/css-rules.cjs');
const { skipUnseenOnTab } = require('../src/features/workspace/card-tab.ts');

// An element with a box and a tabindex attribute; tabIndex reads and writes go through the attribute, as in the browser.
function item(top, height, tabindex = null) {
  const attributes = new Map(tabindex === null ? [] : [['tabindex', tabindex]]);
  return {
    getBoundingClientRect: () => ({ top, bottom: top + height }),
    getAttribute: name => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, String(value)),
    removeAttribute: name => attributes.delete(name),
    get tabIndex() { return attributes.has('tabindex') ? Number(attributes.get('tabindex')) : 0; },
    set tabIndex(value) { attributes.set('tabindex', String(value)); },
  };
}

test('for one Tab press a small card takes what its conversation hides out of the order, then puts each back as it was', () => {
  const above = item(-13000, 20), message = item(-13900, 300, '0'), visibleCopy = item(500, 24), tall = item(-13000, 14000, '0'), below = item(900, 20), skipped = item(-50, 20, '-1');
  const scroller = { getBoundingClientRect: () => ({ top: 90, bottom: 860 }), querySelectorAll: () => [above, message, visibleCopy, tall, below, skipped] };
  const card = { querySelectorAll: selector => (selector === '.reading-scroll' ? [scroller] : []) };
  let restore = null;
  skipUnseenOnTab(card, run => { restore = run; });
  assert.deepEqual([above, message, below].map(node => node.tabIndex), [-1, -1, -1], 'what lies above or below the view is passed over');
  assert.deepEqual([visibleCopy, tall].map(node => node.tabIndex), [0, 0], 'what shows, even in part, keeps its stop');
  restore();
  assert.deepEqual([above.getAttribute('tabindex'), message.getAttribute('tabindex'), below.getAttribute('tabindex'), skipped.getAttribute('tabindex')], [null, '0', null, '-1'],
    'after the press each one has the tabindex it had');
  let later = 0;
  skipUnseenOnTab({ querySelectorAll: () => [] }, () => { later++; });
  assert.equal(later, 0, 'a card with no conversation changes nothing');
});

test('the conversation shows a focus ring when Tab reaches it; so does every control of the right column, where who stands by keeps the secondary ink, never faded', () => {
  const reading = readCss('src/features/reading/reading.css');
  assert.equal(reading.rule('.reading-scroll:focus-visible'), undefined, 'the scroller draws no outline its scrollbars or clipping could hide');
  assert.deepEqual(reading.rule('.reading-ring'), { display: 'none', position: 'absolute', inset: '2px', 'z-index': '2',
    border: '2px solid var(--focus-ring)', 'border-radius': '10px', 'pointer-events': 'none' }, 'the ring sits on the area, above the fades, on all four edges');
  assert.deepEqual(reading.rule('.reading-scroll:focus-visible ~ .reading-ring'), { display: 'block' });
  for (const file of ['native-session/NativeSessionView.tsx', 'terminal/LeadStart.tsx']) {
    const view = fs.readFileSync(path.join(__dirname, '../src/features', file), 'utf8'), at = view.indexOf('<div className="reading-ring" aria-hidden="true" />');
    assert.ok(at > view.indexOf('<div className="reading-scroll" ref={scroller}'), `${file}: the ring comes after its scroller`);
  }
  const work = readCss('src/features/agents/team-work.css'), settings = readCss('src/features/agents/team-column.css');
  const ring = { outline: '2px solid var(--focus-ring)', 'outline-offset': '-2px' };
  assert.deepEqual([work.rule('.team-column :focus-visible'), settings.rule('.team-settings :focus-visible')], [ring, ring], 'drawn inside the control, where the list cannot clip it');
  assert.equal(work.rule(':is(.team-settings-button, .team-fold, .team-person, .team-foot)').color, 'var(--text-2)');
  assert.deepEqual([work, settings].flatMap(sheet => sheet.declarations.filter(({ property }) => property === 'opacity')), [], 'no opacity takes a row below its ink');
});
