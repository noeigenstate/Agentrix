// The team library, the stuck dialog, the activity pane and the Git panel from the UI walk-through: disabled buttons that read, a quote that stands off its
// dialog, whole role labels in a narrow pane, and one scale of type, space and corners in the Git panel.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Module, createRequire } = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const en = require('../electron/locales/en.json');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { THEMES } = require('../src/shared/themes.ts');

const themes = readCss('src/shared/styles/themes.css'), seats = readCss('src/features/agents/seats-dialog.css'), team = readCss('src/features/agents/team-directory.css');
const activity = readCss('src/features/agents/activity-pane.css'), git = readCss('src/features/git/git.css'), settings = readCss('src/features/settings/settings.css');
// The team dialog and the stuck dialog open over the page, on the app's own tokens.
const scopes = THEMES.map(({ id }) => [id, { ...themes.rule(':root'), ...themes.rule(`:root[data-theme="${id}"]`) }]);

function contrast(ink, ground, tokens) {
  const luminance = value => {
    const hex = tokens[/^var\((--[\w-]+)\)$/.exec(value)[1]];
    assert.match(hex, /^#[\da-f]{6}$/i, value);
    return hex.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255).map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  };
  const [light, dark] = [luminance(ink), luminance(ground)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

test('a disabled button of the team dialog reads at 4.5:1 or more on every ground it lies on, and stands out less than one that works', () => {
  const menu = '.seats-menu-item:is(:disabled, [aria-disabled="true"])', current = '.seats-menu-item[aria-checked="true"]:is(:disabled, [aria-disabled="true"])';
  const inks = [['.seats-btn:disabled', ['--bg-card', '--bg-selected', '--bg-menu', '--bg-app']], ['.seats-btn.is-primary:disabled', ['--bg-menu']],
    [menu, ['--bg-menu']], [current, ['--bg-selected']], ['.seats-switch:disabled', ['--bg-menu']]];
  for (const [scope, tokens] of scopes) for (const [selector, grounds] of inks) for (const ground of grounds) {
    const ratio = contrast(seats.rule(selector).color, `var(${ground})`, tokens);
    assert.ok(ratio >= 4.5, `${scope}: ${selector} on ${ground} is ${ratio.toFixed(2)}:1`);
  }
  // The shared button:disabled fades to 45%, which would take the words under 4.5:1 again.
  for (const [selector] of inks) if (!/primary|checked/.test(selector)) assertRule(seats, selector, { opacity: '1' });
  assertRule(seats, '.seats-btn.is-primary:disabled', { background: 'transparent', 'border-color': 'var(--border)' });
  assertRule(seats, '.seats-btn:disabled', { 'font-weight': 'var(--fw-regular)', cursor: 'not-allowed' });
  assert.equal(seats.rule('.seats-btn:disabled')['border-style'], undefined, 'no edge of its own');
});

test('a stuck member’s last words are a padded, rounded well in another grey than the dialog, readable, their label on the first line', () => {
  const said = team.rule('.stuck-said'), ground = settings.rule('.dialog-content').background;
  assertRule(team, '.stuck-said', { padding: 'var(--space-2) var(--space-3)', 'border-radius': 'var(--radius-control)', position: 'relative' });
  assertRule(team, '.stuck-facts', { 'align-items': 'baseline' });
  for (const [scope, tokens] of scopes) {
    assert.ok(contrast(said.background, ground, tokens) > 1.05, `${scope}: the well is told from the dialog`);
    assert.ok(contrast(team.rule('.stuck-facts dd').color, said.background, tokens) >= 4.5, scope);
  }
});

test('the Git panel takes every size, weight, corner and space from the shared scale, and its buttons are 32px high', () => {
  for (const { selector, property, value } of git.declarations) {
    const says = `${selector} { ${property}: ${value} }`;
    if (/^(font|font-size|font-weight|line-height)$/.test(property)) assert.ok(value === 'inherit' || !/\d|system-ui/.test(value.replace(/var\([^)]*\)/g, '')), says);
    if (/^(padding|margin|gap)|radius$/.test(property)) assert.doesNotMatch(value.replace(/calc\(var\(--radius-panel\) - 1px\)/, ''), /[1-9]\d*px/, says);
  }
  for (const selector of ['.git-hunk-action', '.git-history-pages button', '.git-toolbar .icon-button']) assertRule(git, selector, { height: 'var(--h-control)' });
  assertRule(git, '.git-file', { 'min-height': '28px', padding: 'var(--space-1) var(--space-2) var(--space-1) var(--space-4)' }, 'a file keeps its 28px row');
  assertRule(git, '.git-commit-row', { height: '58px' });
});

test('in a narrow pane a long English role label takes a second line instead of an ellipsis, and leaves the model and its setting their room', () => {
  const pane = '@container activity (max-width: 280px)', label = '.activity-routing-rows:lang(en):not([data-compact]) .activity-routing-role';
  assert.partialDeepStrictEqual(activity.rule(label, pane), { 'white-space': 'normal', '-webkit-line-clamp': '2' });
  assert.equal(activity.rule('.activity-routing-rows:lang(en)', pane)['--routing-label-width'], '80px');
  assertRule(activity, '.activity-routing-row', { 'grid-template-columns': 'var(--routing-label-width) minmax(0, max-content) minmax(0, 1fr)',
    'grid-template-rows': 'minmax(var(--routing-row-height), auto)' });
});

test('before the Orchestrator starts, the pane opens with a short title, so the note under it has the whole width', () => {
  for (const [language, title] of [['zh', '活动'], ['en', 'Activity']]) {
    const file = path.join(__dirname, '../src/features/agents/ActivityPane.tsx'), mod = new Module(file, module);
    mod.require = name => name.endsWith('.css') ? {} : name === '../../shared/i18n' ? { t: key => language === 'en' ? en[key] ?? key : key }
      : ['./SeatsHost', './RoutingKeyCard', './ApiUsage'].includes(name) ? new Proxy({}, { get: () => () => null })
        : name === '../../shared/cli-names' ? { cliNames: () => 'CLI' } : createRequire(file)(name);
    const compilerOptions = { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 };
    mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions }).outputText, file);
    const html = renderToStaticMarkup(React.createElement(mod.exports.ActivityPane, { terminal: { id: 't', cliActive: false } }));
    assert.match(html, new RegExp(`<section class="activity-card"><h3 class="activity-card-title">${title}</h3><p class="activity-empty">`));
  }
  // The host's 「···」 lies over the card's first line alone.
  assertRule(activity, '.activity-pane > :first-child > :first-child', { 'padding-inline-end': 'var(--activity-head-end, 0px)' });
});
