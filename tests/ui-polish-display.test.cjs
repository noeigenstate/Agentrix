// The window walk's display fixes: settings hints that never leave one word on a line, a report head that drops its model first on a narrow card,
// the @ list's status in words, and the acceptance fixture answering a message under the window's own id.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const tokens = require('../src/features/reading/mention-tokens.ts');

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);

test('settings hints and theme descriptions wrap with no lone last word, and the theme tiles reach the dropdowns’ right edge', () => {
  const css = readCss('src/features/settings/settings.css');
  for (const selector of ['.setting-row small', '.theme-option-text small']) assertRule(css, selector, { 'text-wrap': 'balance' });
  assertRule(css, '.about-channel-note', { 'text-wrap': 'pretty' });
  assert.equal(css.rule('.theme-option')['max-width'], undefined, 'no tile stops short of the row');
  assertRule(css, '.theme-option', { flex: '1 1 200px' });
});

test('a report head narrower than 480px hides the model first; its time and files changed stay', () => {
  const css = readCss('src/features/room/room-report.css');
  assertRule(css, '.reading-step.is-report > .reading-step-body > .reading-step-head', { container: 'room-report-head / inline-size' });
  assert.deepEqual(css.rule('.reading-step.is-report .reading-step-model', '@container room-report-head (max-width: 480px)'), { display: 'none' });
  assert.equal(css.rule('.room-report-meta', '@container room-report-head (max-width: 480px)'), undefined, 'the facts are never hidden');
});

test('each @ row says its status in grey words at its right end, heard once through the mark’s label; the dot is 8px', () => {
  const harness = hookHarness('src/features/reading/MentionPalette.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) }), './i18n': { t: fill },
    './Timeline': { AgentMark: () => React.createElement('i') }, './mention-tokens': tokens,
  });
  try {
    const { MentionPalette } = harness.load('src/features/reading/MentionPalette.tsx'), running = [{ runId: 'r', title: 'API' }];
    const member = (name, extra) => ({ seat: name, name, model: 'm', agent: 'claude', running: [], lastRunId: null, billing: 'subscription', ...extra });
    const team = [member('甲', { awaiting: true }), member('乙', { stuck: { since: 1, reason: 'silent', runId: 'r' } }), member('丙', { running }),
      member('丁', { presence: { state: 'offline', reason: 'ssh' } }), member('戊', {})];
    const mentions = { open: true, items: team.map(entry => ({ kind: 'member', member: entry, lead: false })), files: [], selection: 0, listId: 'l', optionId: index => `l-${index}`, complete() {} };
    const html = renderToStaticMarkup(React.createElement(MentionPalette, { mentions }));
    const rows = [...html.matchAll(/data-state="([^"]+)" class="[^"]+"><div class="reading-member-mark" role="img" aria-label="([^"]+)"/g)].map(([, state, label]) => [state, label]);
    assert.deepEqual(rows, ['等你确认', '卡住了', '干活中', '离线 · 远程电脑连不上', '在线'].map(word => [word, word]), 'the words drawn are the mark’s label');
  } finally { harness.dispose(); }
  const css = readCss('src/features/reading/room-mentions.css');
  assertRule(css, '.reading-member::before', { content: 'attr(data-state) / ""', order: '1', 'text-align': 'end', color: 'var(--text-2)' });
  assertRule(css, '.reading-member-dot', { width: '8px', height: '8px' });
});

test('the acceptance fixture answers a message to roles under the id the window gave it, so the window keeps its bubble', async t => {
  const { installFixture } = await import('./fixtures/ui-acceptance.mjs');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-ui-polish-'));
  const handlers = new Map(), ipcMain = { removeHandler: channel => handlers.delete(channel), handle: (channel, handler) => handlers.set(channel, handler) };
  const BrowserWindow = { getAllWindows: () => [{ webContents: { send() {} } }] };
  t.after(async () => {
    await fs.rm(folder, { recursive: true, force: true });
    for (const key of Object.keys(globalThis).filter(name => name.startsWith('uiAcceptance'))) delete globalThis[key];
  });
  const workspace = { projects: [{ id: 'room', path: folder, terminals: [{ id: 'pane' }] }] };
  await installFixture({ evaluate: async (install, data) => install({ ipcMain, BrowserWindow }, data) }, { evaluate: async () => ({ value: workspace }) }, 'room');
  const send = messageId => handlers.get('room:send')({}, 'room', 'pane', { messageId, text: 'hi', targets: [{ seat: 'qa' }] }).value;
  assert.equal(send('first').messageId, 'first');
  globalThis.uiAcceptanceRefusal = 'failed';
  assert.deepEqual([send('second').messageId, send('second').deliveries[0].status], ['second', 'failed']);
});
