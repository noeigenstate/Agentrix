// Words keep their sub-pixel edges only on a plain opaque box that Chromium knows lies under all of them. A dialog is a round card over a see-through scrim, which is none,
// so what it holds brings its own. Measured in the window: without these rules every word of these dialogs is drawn with grey edges (tests/text-sharpness.test.cjs has the scrollers).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const settings = readCss('src/features/settings/settings.css'), workspace = readCss('src/features/workspace/workspace.css');
const guide = readCss('src/features/guide/guide.css'), popup = readCss('src/features/files/file-popup.css');
const sheet = background => ({ content: "''", position: 'absolute', 'z-index': '-1', background });

test('what a dialog holds lies on the dialog\'s own colour', () => {
  assert.equal(settings.rule('.dialog-content').background, settings.rule('.settings-dialog').background);
  for (const [css, selector] of [[guide, '.guide-content'], [readCss('src/features/workspace/project-image.css'), '.project-image-dialog .dialog-content'],
    [readCss('src/features/files/files.css'), '.remote-files-dialog .dialog-content']]) assert.equal(css.rule(selector).background, undefined, `${selector} keeps it`);
});

test('a list that scrolls inside a dialog is painted after the words around it', () => {
  for (const [css, selector] of [[guide, '.guide-notes'], [workspace, '.recent-projects ul'], [workspace, '.ssh-auth-message']]) {
    assertRule(css, selector, { position: 'relative', background: 'var(--bg-card)' });
  }
});

test('Settings clips nothing: a sheet lies inside its round corners, and each part over it is opaque and rounds the corners it reaches', () => {
  const card = settings.rule('.settings-dialog').background, dialog = settings.rule('.settings-dialog.settings-paned');
  assert.deepEqual([dialog.overflow, dialog.isolation], ['visible', 'isolate']);
  assertRule(settings, '.settings-paned::before', { ...sheet(card), inset: '5px' });
  assertRule(settings, '.settings-pane::before', { ...sheet(card), inset: '0' });
  assertRule(settings, '.settings-pane', { position: 'relative', isolation: 'isolate', 'border-bottom-right-radius': '15px' });
  assertRule(settings, '.settings-sidebar', { overflow: 'clip', background: 'var(--bg-sidebar)', 'border-radius': '15px 0 0 15px' });
  assertRule(settings, '.settings-main-head', { overflow: 'clip', background: card, 'border-top-right-radius': '15px' });
  const narrow = '@media (max-width: 640px)';
  assert.equal(settings.rule('.settings-sidebar', narrow)['border-radius'], '15px 15px 0 0', 'stacked, the sidebar has both top corners');
  assert.equal(settings.rule('.settings-main-head', narrow)['border-top-right-radius'], '0');
  assert.equal(settings.rule('.settings-pane', narrow)['border-bottom-left-radius'], '15px', 'and the page both bottom ones');
});

test('a folder\'s list in the file popup, too short to scroll, has a ground inside its own clip', () => {
  const folder = popup.rule('.file-popup-folder');
  assert.deepEqual([folder.position, folder.isolation], ['relative', 'isolate']);
  assertRule(popup, '.file-popup-folder::before', { ...sheet(folder.background), inset: '0' });
});
