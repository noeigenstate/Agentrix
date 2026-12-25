// What a restyled element costs: Chromium files a rule by the class, tag, id or attribute its selector ends in, and tries the ones it cannot file on every element.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');

const FLOATS = ':is(.select-menu, .dropdown, .notice-toast, .seats-menu, .seats-nowbox, .settings-dialog, .file-popup, .seats-dialog, .member-window)';
// The ones that stand: what has to reach every element or scroller, and lists other tests name word for word.
const STAND = new Set(['*', ':is(.text-button, .dropdown button):disabled',
  '::selection', '::-webkit-scrollbar', '::-webkit-scrollbar-thumb', '::-webkit-scrollbar-thumb:is(:hover, :active)', '::-webkit-scrollbar-track',
  '::-webkit-scrollbar-corner', ':is(:hover, :focus-visible)', FLOATS, `${FLOATS}::after`, ':is(.settings-dialog, .file-popup, .seats-dialog, .member-window)::after',
  ':is(.button, .icon-button, .seats-btn:not([role="tab"])):active:not(:disabled, .window-actions .icon-button)',
  `:root[data-theme="light"] :is(\n  .tree-row.file-selected, .select-menu li[aria-selected="true"]:not([aria-disabled="true"]),
  .settings-nav button[aria-current="page"], .sticky tr[data-expanded="true"]\n)`,
  ...['off', 'system'].flatMap(mode => ['*', '*::before', '*::after', '*::backdrop'].map(end => `:root[data-motion="${mode}"] ${end}`))]);

// Splits at the top level only: what stands inside () or [] stays whole.
function split(text, at) {
  const parts = [''];
  let depth = 0;
  for (const char of text) {
    depth += /[([]/.test(char) - /[)\]]/.test(char);
    if (!depth && at.test(char)) parts.push(''); else parts[parts.length - 1] += char;
  }
  return parts.map(part => part.trim()).filter(Boolean);
}

function filed(selector) {
  const end = split(selector, /[\s>+~]/).at(-1);
  if (/^[a-z]|:(root|focus-visible|focus)\b/i.test(end)) return true;
  const list = /^:(?:is|where)\((.*?)\)$/.exec(end)?.[1];
  if (list && split(list, /,/).length === 1) return filed(list);
  return /[.#[]/.test(end.replace(/\((?:[^()]|\([^()]*\))*\)/g, ''));
}

test('a shared rule ends in a class, a tag or an attribute, so it is not tried on every element', () => {
  for (const list of [':is(.a, .b)::after', '.x :is(.a, .b):hover', ':where(.a, button)', '.x *', '::before', ':not(.a)']) assert.equal(filed(list), false, list);
  for (const plain of ['.a::after', ':where(button:hover)', ':where(.a:not(:disabled, .b))', '.x > li:is(.a, .b)', '[role="tab"]:active']) assert.equal(filed(plain), true, plain);
  for (const file of ['styles/styles.css', 'styles/themes.css', 'styles/workbench.css', 'styles/typography.css', 'Select.css']) {
    const rules = readCss(`src/shared/${file}`).blocks.filter(({ selector, context }) => !selector.startsWith('@') && !context.some(name => name.startsWith('@keyframes')));
    assert.deepEqual(rules.flatMap(({ selectors }) => selectors).filter(selector => !STAND.has(selector) && !filed(selector)), [], file);
  }
});

test('motion off reaches every element, also one added later, by a rule on * and on each pseudo-element', () => {
  const styles = readCss('src/shared/styles/styles.css'), still = { animation: 'none !important', transition: 'none !important', 'will-change': 'auto !important' };
  for (const end of ['*', '*::before', '*::after', '*::backdrop']) {
    assert.deepEqual(styles.rule(`:root[data-motion="off"] ${end}`), still, end);
    assert.deepEqual(styles.rule(`:root[data-motion="system"] ${end}`, '@media (prefers-reduced-motion: reduce)'), still, end);
  }
});
