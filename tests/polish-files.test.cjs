// The finish of the files, Git, dashboard and terminal frames: one size for each kind of icon, the smallest text 12px, the shared corners and motion,
// and one line for what ends a row.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const src = path.join(__dirname, '../src/features'), read = file => fs.readFileSync(path.join(src, file), 'utf8'), sheet = file => readCss(`src/features/${file}`);
const files = readCss('src/features/files/files.css'), git = readCss('src/features/git/git.css'), dash = readCss('src/features/dashboard/dashboard.css');

test('icons are 12 inline, 16 in a control and 20 for 更多 or a wait, and every close cross of a window or a tab is 16', () => {
  const own = ['files', 'git'].flatMap(folder => fs.readdirSync(path.join(src, folder)).filter(name => name.endsWith('.tsx')).map(name => `${folder}/${name}`));
  // 28 is the mark over a message that fills the view.
  for (const file of [...own, 'terminal/ProjectTerminals.tsx']) for (const [, size] of read(file).matchAll(/ size=\{(\d+)\}/g)) assert.ok(['12', '16', '20', '28'].includes(size), `${file}: ${size}`);
  for (const file of ['files/FilePopup.tsx', 'files/FilePreview.tsx', 'git/GitDiffView.tsx', 'dashboard/Dashboard.tsx']) assert.deepEqual(read(file).match(/<X size=\{\d+\}/g), ['<X size={16}'], file);
});

test('no text of these views is smaller than 12px, and the remote files’ title is a dialog’s', () => {
  for (const file of ['files/files.css', 'files/file-popup.css', 'git/git.css', 'voice/voice-overlay.css', 'terminal/lead-start.css']) {
    for (const { selector, property, value } of sheet(file).declarations) if (/^font(-size)?$/.test(property)) assert.doesNotMatch(value, /\b(\d|1[01])px/, `${file} ${selector}`);
  }
  assertRule(files, '.remote-files-dialog .dialog-heading h2', { 'font-size': 'var(--fs-verdict)', 'line-height': 'var(--lh-verdict)' });
});

test('a conflict’s buttons are 24px high, all a line of code leaves, and the transfer bar moves in the shared time', () => {
  assertRule(files, '.conflict-actions button', { height: '24px', 'font-size': 'var(--fs-meta)' });
  assertRule(files, '.remote-files-progress-track > span', { transition: 'transform var(--motion-fast)' });
});

test('Git’s letters end where the counts over them do, and the branch alone carries the branch mark', () => {
  assertRule(git, '.git-badge', { 'text-align': 'right' });
  assert.equal(read('git/GitPanel.tsx').match(/<GitBranch /g).length, 1);
});

test('the dashboard’s chosen range is a fill alone, on hover too', () => {
  assertRule(dash, '.dash .button[aria-pressed="true"]', { background: 'var(--bg-selected)' });
  assert.equal(dash.rule('.dash .button[aria-pressed="true"]')['border-color'], undefined);
  assertRule(dash, '.dash .button:hover:not(:disabled, [aria-pressed="true"])', { 'border-color': 'var(--border-hover)' });
  assert.ok(!dash.blocks.some(({ selector }) => selector.includes('.button') && selector.includes('::after')));
});
