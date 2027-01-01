const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss } = require('./helpers/css-rules.cjs');

// From 150% scale Chromium composites every scroller, and words on a layer without an opaque background of their own lose their sub-pixel edges.
// So every scroller of words outside the conversation paints a plain opaque colour. Chromium paints that with the content and under the scrollbar alike;
// "local" keeps it off the strip under the scrollbar, where whatever lies behind showed as a stripe of another colour.
const painted = {
  'src/features/files/files.css': ['.file-tree', '.remote-files-list', '.remote-files-list.is-drop-target', '.file-code-scroll'],
  'src/features/files/markdown.css': ['.markdown-body', '.markdown-body pre', '.markdown-body table'],
  'src/features/files/file-popup.css': ['.file-popup-folder'],
  'src/features/git/git.css': ['.git-panel', '.git-diff-body', '.git-hunk-lines'],
  'src/features/settings/settings.css': ['.settings-dialog', '.settings-pane', '.beta-agreement-text'],
  'src/features/agents/activity-pane.css': ['[data-scroll="list"] > .activity-routing-rows'],
  'src/features/agents/team-column.css': ['.team-pane-list'],
  'src/features/agents/member-window.css': ['.member-window-tasks', '.member-window-log'],
  'src/features/agents/team-directory.css': ['.team-directory-members', '.stuck-said'],
  'src/features/agents/seats-dialog.css': ['.seats-strip', '.seats-chart', '.seats-menu-list', '.seats-groups', '.seats-library', '.seats-review-control',
    '.seats-review-scroll', '.seats-role-editor-body', '.seats-role-fields :is(input:not([type="checkbox"]), textarea)'],
  'src/features/team-memory/team-memory.css': ['.tm-panel', '.tm-form > :is(input, textarea)'],
  'src/features/workspace/workspace.css': ['.grid-area', '.recent-projects ul', '.ssh-auth-message'],
  'src/shared/styles/styles.css': ['.dropdown'], 'src/shared/Select.css': ['.select-menu'],
};
// A scroller whose colour another rule paints.
const paintedBy = { '.seats-body:has(.seats-chart) .seats-strip': '.seats-strip', '.explorer-context-menu': '.dropdown', '.file-versions-menu': '.dropdown',
  '.dropdown.column-projects': '.dropdown' };
// A scroller left as it is, and why.
const leftOut = {
  '.activity-main > .activity-main-tasks[data-expanded], .activity-call-groups': 'it keeps a gutter aside for its scrollbar, where a colour of its own would not reach',
  '.activity-pane:has(> [data-scroll="pane"])': 'the side panel, painted with its edge shade by workspace.css',
  '.activity-pane.has-team': 'the side panel, painted with its edge shade by workspace.css',
  '.terminal-grid.has-splits': 'a terminal style; its colour is the split lines between terminals',
  '.image-viewport': 'a picture only', '.file-popup-picture.is-full': 'a picture only',
  '.room-question-body .reading-markdown pre': 'a code block of the conversation, painted by reading.css',
  '.room-report-unit pre': 'a code block of the conversation, painted by reading.css',
  '.room-talk-message .reading-markdown pre': 'a code block of the conversation, painted by reading.css',
};

function sheets() {
  const dirs = ['room', 'files', 'git', 'settings', 'agents', 'home', 'team-memory'].map(name => `src/features/${name}`);
  const inDirs = dirs.flatMap(dir => {
    const full = path.join(__dirname, '..', dir);
    return fs.existsSync(full) ? fs.readdirSync(full).filter(name => name.endsWith('.css')).map(name => `${dir}/${name}`) : [];
  });
  return [...inDirs, 'src/features/workspace/workspace.css', 'src/shared/styles/styles.css', 'src/shared/styles/workbench.css', 'src/shared/Select.css'];
}

test('every scroller of words paints a solid surface colour, and a new scroller must be painted or say why not', () => {
  for (const file of sheets()) {
    for (const { selector, properties } of readCss(file).blocks) {
      if (!['overflow', 'overflow-x', 'overflow-y'].some(key => /\b(auto|scroll)\b/.test(properties[key] ?? ''))) continue;
      if (leftOut[selector]) continue;
      const paint = paintedBy[selector] ?? selector;
      assert.ok(Object.values(painted).some(list => list.includes(paint)), `${file}: ${selector} scrolls words; paint it or say why not`);
    }
  }
  for (const [file, selectors] of Object.entries(painted)) {
    const sheet = readCss(file);
    for (const selector of selectors) assert.match(sheet.rule(selector).background, /^(var\(--bg-[a-z]+\)|inherit)$/, `${selector} paints a surface token`);
  }
});

test('under a scrollbar the colour is the content\'s: no scroller\'s colour is "local", keeps a gutter aside or has the system\'s own bar', () => {
  for (const file of sheets()) {
    for (const { selector, properties } of readCss(file).blocks) {
      if (leftOut[selector]) continue;
      for (const key of ['background', 'background-attachment']) assert.doesNotMatch(properties[key] ?? '', /\blocal\b/, `${file}: ${selector}`);
    }
  }
  // Chromium paints the colour in both places only for the app's own bar (styles.css) and no reserved gutter; the system's bar has a track of its own colour.
  assert.equal(readCss('src/shared/styles/styles.css').rule('::-webkit-scrollbar-track').background, 'transparent');
  for (const [file, selectors] of Object.entries(painted)) {
    for (const selector of selectors) {
      const rule = readCss(file).rule(selector);
      for (const key of ['scrollbar-width', 'scrollbar-color', 'scrollbar-gutter', 'background-clip']) assert.equal(rule[key], undefined, `${selector}: ${key}`);
    }
  }
});

// A round clip around words costs them their sub-pixel edges from 150% scale, and so does a see-through dim under a window that clips them.
test('the project\'s side draws its round corners over its content instead of clipping it', () => {
  const sheet = readCss('src/shared/styles/workbench.css'), panel = '.focus-mode .main-workspace', beside = '.focus-mode .workspace-layout > .focus-sidebar + .main-workspace';
  for (const { selector, properties } of sheet.blocks) if (/\.main-workspace$/.test(selector)) assert.equal(properties.overflow, undefined, selector);
  const { 'border-radius': radius, 'box-shadow': shadow } = sheet.rule(panel), frame = sheet.rule(`${panel}::after`);
  assert.equal(radius, 'var(--radius-panel)');
  assert.deepEqual([frame.border, frame['border-radius'], frame['clip-path'], frame['pointer-events']], ['inherit', 'inherit', 'inset(0)', 'none']);
  // Exactly on the panel's own border: a border is drawn in whole screen pixels, so at 150% an inset of -1px doubles the dark theme's hairline.
  assert.deepEqual([frame.inset, frame['box-sizing'], frame.width, frame.height, frame['place-self']], ['0', 'content-box', '100%', '100%', 'unsafe center']);
  // Outside the round edge: the panel's own lift over the canvas, not over the card colour --bg-app has in here.
  assert.equal(frame['box-shadow'], `${shadow}, 0 0 0 var(--space-2) var(--bg-titlebar)`);
  assert.equal(sheet.rule(panel)['--bg-app'], 'var(--bg-card)');
  assert.deepEqual([sheet.rule(beside)['border-left'], sheet.rule(`${beside}::after`)['justify-self']], ['0', 'start'], 'beside the sidebar there is no left edge to draw');
  // Over a panel with an open menu, under everything that opens over the page.
  const menu = Number(readCss('src/features/workspace/workspace.css').rule('.project-panel.has-menu')['z-index']);
  assert.ok(Number(frame['z-index']) > menu && Number(frame['z-index']) < 50, frame['z-index']);
});

test('the reasons a scroller is left out hold, and the sidebar\'s scrollers keep its rounded corner', () => {
  const activity = readCss('src/features/agents/activity-pane.css');
  assert.equal(activity.rule('.activity-main > .activity-call-rows, .activity-call-groups')['scrollbar-gutter'], 'stable');
  assert.deepEqual(activity.declarations.filter(({ property }) => /mask/.test(property)), [], 'a mask would have its words drawn again as it scrolls');
  assert.equal(readCss('src/features/reading/reading.css').rule('.reading-code pre')['background-attachment'], 'local');
  // The sidebar clips nothing: its bottom-left corner is the panel's radius inside a 1px edge, and the tree and the Git panel reach it.
  assert.equal(readCss('src/shared/styles/workbench.css').rule('.focus-mode .workspace-layout > .focus-sidebar')['border-radius'],
    'var(--radius-panel) 0 0 var(--radius-panel)');
  assert.match(readCss('src/features/files/files.css').rule('.focus-sidebar').border, /^1px /);
  for (const [file, selector] of [['src/features/files/files.css', '.file-tree'], ['src/features/git/git.css', '.git-panel']]) {
    assert.equal(readCss(file).rule(selector)['border-bottom-left-radius'], 'calc(var(--radius-panel) - 1px)', selector);
  }
});
