// Hierarchy and contrast from the UI walk-through: the / and @ lists tell the keys' row from the pointer's, a role's report spaces its parts and draws its
// lists as the lead's reply does, the member window's task words read at 4.5:1, and Settings keeps its rhythm in a short window.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { THEMES } = require('../src/shared/themes.ts');

const themes = readCss('src/shared/styles/themes.css'), reading = readCss('src/features/reading/reading.css');
const report = readCss('src/features/room/room-report.css'), member = readCss('src/features/agents/member-window.css');
const settings = readCss('src/features/settings/settings.css');
const workbench = '.workspace-layout:not(:has(> .home-layer))';

// Every theme, on the app's own tokens and inside the workbench's staged ones.
const scopes = THEMES.flatMap(({ id }) => {
  const theme = `:root[data-theme="${id}"]`, app = { ...themes.rule(':root'), ...themes.rule(theme) };
  return [[`${id}`, app], [`${id} workbench`, { ...app, ...themes.rule(workbench), ...themes.rule(`${theme} ${workbench}`) }]];
});
function color(value, tokens) {
  const variable = /^var\((--[\w-]+)\)$/.exec(value);
  if (variable) return color(tokens[variable[1]], tokens);
  assert.match(value, /^#[\da-f]{6}$/i, `expected an opaque theme colour, got ${value}`);
  return value.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255);
}
function contrast(ink, ground) {
  const luminance = rgb => rgb.map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
    .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  const [light, dark] = [luminance(ink), luminance(ground)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}
const px = value => parseFloat(value);

test('the / and @ lists: the row Enter picks has a 2px bar on its inner edge that moves no word; the pointer’s row has a fill only', () => {
  assertRule(reading, '.reading-command', { position: 'relative', padding: '0 8px' });
  assertRule(reading, '.reading-command[aria-selected="true"]::after', { position: 'absolute', left: '0', width: '2px', background: 'var(--select-bar)' });
  assert.deepEqual([reading.rule('.reading-command:hover'), reading.rule('.reading-command[aria-selected="true"]')],
    [{ background: 'var(--bg-hover)' }, { background: 'var(--bg-selected)' }], 'fills only: no padding or border shifts the words');
  for (const [scope, tokens] of scopes) {
    const ratio = contrast(color('var(--select-bar)', tokens), color('var(--bg-selected)', tokens));
    assert.ok(ratio >= 3, `${scope}: the bar on the selected fill is ${ratio.toFixed(2)}:1`);
  }
});

test('a role’s report has the conversation’s list dots; its tags and words stand from its opening as the lead’s do', () => {
  assertRule(reading, '.reading-markdown ul > li::before', { content: "''" });
  assert.deepEqual(report.declarations.filter(({ selector }) => /li\b|::before$/.test(selector) && !/decide/.test(selector)), [], 'the report takes no dot away');
  const lead = readCss('src/features/reading/reply-lead.css');
  assert.equal(report.rule('.room-report-lead + .reading-proof')['margin-top'], lead.rule('.reading-markdown > .reading-lead.has-facts')['margin-bottom']);
  assert.equal(report.rule('.room-report-lead + .reading-proof ~ .room-report-points')['margin-top'], lead.rule('.reading-markdown > .reading-proof').margin.split(' ')[2]);
  assert.equal(report.rule('.room-report-points:not(:first-child)')['margin-top'], lead.rule('.reading-markdown > .reading-lead')['margin-bottom']);
});

test('the member window’s task words read at 4.5:1 or more in both themes, and a failed state’s dot keeps its colour', () => {
  const rows = ['--bg-card', '--bg-hover', '--bg-selected'], words = [
    ['.member-window-task[aria-selected="true"] time', ['--bg-selected']],
    ...['', '.is-waiting', '.is-failed'].map(state => [`.member-window-task-sub${state}`, rows]),
    ...['', '.is-running', '.is-waiting', '.is-done', '.is-failed'].map(state => [`.member-window-tag${state}`, ['--bg-selected']]),
  ];
  for (const [scope, tokens] of scopes) {
    for (const [selector, grounds] of words) {
      for (const ground of grounds) {
        const ratio = contrast(color(member.rule(selector).color, tokens), color(`var(${ground})`, tokens));
        assert.ok(ratio >= 4.5, `${scope}: ${selector} on ${ground} is ${ratio.toFixed(2)}:1`);
      }
    }
  }
  assert.deepEqual([member.rule('.member-window-task-sub.is-failed').color, member.rule('.member-window-dot.is-failed').background],
    ['var(--danger-text)', 'var(--danger)']);
});

test('Settings in a short window: a 64–72px head that keeps its title and hint, rows 10–12px off their dividers, 20px before the terminal fonts', () => {
  const short = '@media (max-height: 800px)', head = settings.rule('.settings-main-head', short);
  assert.ok(px(head.height) >= 64 && px(head.height) <= 72, `the head is ${head.height}`);
  const title = settings.rule('.settings-main-head h3', short), hint = settings.rule('.settings-main-head p');
  assert.ok(px(title['line-height']) + px(hint.margin.split(' ')[0]) + px(hint['line-height']) <= px(head.height), 'the title and its hint fit in it');
  assert.ok(![title, settings.rule('.settings-main-head p', short)].some(rule => rule?.display === 'none'), 'neither is hidden');
  const [block] = settings.rule('.setting-row', short).padding.split(' ').map(px);
  assert.ok(block >= 10 && block <= 12, `a row stands ${block}px off its dividers`);
  assert.equal(settings.rule('.setting-row:not(.terminal-font-row) + .terminal-font-row', short)['margin-top'], '20px');
});

test('a terminal font box keeps a dropdown’s width beside a long hint, so the controls on the right share one edge', () => {
  const box = settings.rule('.setting-row.terminal-font-row input'), dropdown = settings.rule('.setting-row .select-trigger');
  assert.deepEqual([box.flex, box.width], [dropdown.flex, dropdown.width]);
});
