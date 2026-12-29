// The first round of a design review: a question's field under its title, error words in the readable red, one focus ring for all that takes the keyboard,
// a busy sign that reads without motion, and overlays that keep their scrolling to themselves.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const styles = readCss('src/shared/styles/styles.css'), select = readCss('src/shared/Select.css'), workspace = readCss('src/features/workspace/workspace.css');
const reading = readCss('src/features/reading/reading.css'), motion = readCss('src/features/reading/reading-motion.css');
const member = readCss('src/features/agents/member-window.css'), team = readCss('src/features/agents/team-directory.css');
const native = readCss('src/features/native-session/native-session.css'), task = readCss('src/features/native-session/task-line.css');
const RING = { outline: '2px solid var(--focus-ring)' };

test('a question’s field and its mistake stand under the title, which floats at full width', () => {
  assertRule(native, '.native-ask legend', { float: 'left', width: '100%' });
  for (const part of ['.native-ask .reading-question-input', '.native-ask .form-error']) assertRule(native, part, { clear: 'both' });
});

test('the start screen shows the ring a card shows while its result waits', () => {
  assert.deepEqual(workspace.rule('.empty-hints .status-dot'), { ...workspace.rule('.status-badge.is-review .status-dot'), color: 'var(--success-text)' });
});

test('error words take the readable red; marks and edges keep the other', () => {
  for (const [css, words] of [[workspace, '.form-error'], [reading, '.reading-notice-why'], [member, '.member-window-status.is-stuck'],
    [member, '.member-window-report > .member-window-reason'], [member, '.member-window-error'], [team, '.stuck-facts dd.is-bad']]) {
    assertRule(css, words, { color: 'var(--danger-text)' });
  }
  const left = [styles, select, workspace, reading, motion, member, team, native, task].flatMap(css => css.declarations)
    .filter(({ property, value }) => property === 'color' && value === 'var(--danger)').map(({ selector }) => selector);
  assert.deepEqual(left, ['.error-toast > svg', '.startup-message.is-failed > svg', '.panel-error > svg', '.member-window-mark.is-bad']);
});

test('without motion the busy sign is an hourglass, by the app’s setting and by the system’s', () => {
  // The d property takes the string alone: with a fill rule before it Chromium drew nothing.
  assert.match(styles.rule('.loading-spinner')['--still'], /^path\("M[\d,A-Z]+Z"\)$/);
  assertRule(styles, ':root[data-motion="off"] .loading-spinner path', { d: 'var(--still)' });
  assert.deepEqual(styles.rule(':root[data-motion="system"] .loading-spinner path', '@media (prefers-reduced-motion: reduce)'), { d: 'var(--still)' });
});

test('links, summaries, tabs and scrolled regions show the focus ring, the conversation only its own, and a text box one that high contrast draws', () => {
  assertRule(styles, ':where(a, summary):focus-visible', { ...RING, 'outline-offset': '2px' });
  assertRule(styles, ':where([role="tab"], [tabindex="0"]:not(.reading-scroll)):focus-visible', { ...RING, 'outline-offset': '-2px' });
  const box = { outline: '2px solid transparent', 'box-shadow': 'var(--focus-soft)' };
  assertRule(workspace, ':is(.remote-project-fields input, .ssh-secret-input, .file-name-label input):focus-visible', box);
  assertRule(reading, '.reading-question-input input:focus-visible', box);
});

test('what scrolls over the page never moves the page', () => {
  for (const [css, box] of [[task, '.task-list'], [member, '.member-window-tasks'], [member, '.member-window-log'], [select, '.select-menu'],
    [workspace, '.recent-projects ul'], [styles, '.explorer-context-menu'], [reading, '.reading-commands.dropdown']]) {
    assertRule(css, box, { 'overflow-y': 'auto', 'overscroll-behavior': 'contain' });
  }
});

test('changing numbers keep their width, Send sinks as other buttons do, and one that is off does not', () => {
  for (const [css, words] of [[styles, '.soft-tag'], [styles, '.eyebrow'], [workspace, '.status-badge'], [workspace, '.recent-open time'], [reading, '.reading-unseen'],
    [member, '.member-window-stages small'], [member, '.member-window-jump']]) assertRule(css, words, { 'font-variant-numeric': 'tabular-nums' });
  assert.ok(!motion.declarations.some(({ property }) => property === 'scale'), 'no depth of its own');
  assert.deepEqual(styles.rule('[aria-disabled="true"]:active'), { scale: 'none !important' });
});
