const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss } = require('./helpers/css-rules.cjs');

// What Agentrix tells about a session (a global rules file, a compaction, a dropped result, a change of sign-in, a conversation not found) is a quiet line
// of its own: no avatar, no name and no model, never part of the agent's reply. The global Codex rules file is told once, not by every session.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const names = new Map();
const loader = () => rendererLoader({
  '@phosphor-icons/react': new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) }),
  './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) },
  './useSeatNames.ts': { useSeatNames: () => names, useTeam: () => ({ names, conductor: false, lead: null }) },
}, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const load = loader();
const { applyEvents, emptyModel } = load('src/features/native-session/native-model.ts');
const { nativeEntries } = load('src/features/native-session/native-entries.ts');
const { ConversationFeed, ConversationDecorations } = load('src/features/reading/ConversationFeed.tsx');

before(() => load('src/shared/i18n.ts').applyLanguage('zh'));

function stream(session, provider = 'codex') {
  let sequence = 0;
  return (type, payload, extra = {}) => ({ schemaVersion: 1, eventId: `${session}:${++sequence}`, sequence, connectionEpoch: 'ep1', provider,
    transport: provider === 'codex' ? 'codex-app-server' : 'claude-sdk', projectId: 'p', terminalId: 't', runtimeSessionId: session, providerSessionId: null,
    runId: null, turnId: null, itemId: null, receivedAtMs: sequence * 60000, occurredAtMs: sequence * 60000, replay: false, type, payload, ...extra });
}
const state = (ev, value) => ev('session.state', { state: value, reason: null });
const said = (ev, id, kind, text) => ev('item.upsert', { kind, status: 'completed', content: { text } }, { itemId: id });
const RULES = '~/.codex/AGENTS.md';
const reader = { start: 0, status: null, running: false, beforeResult: null, afterResult: null };
const feed = entries => renderToStaticMarkup(React.createElement(ConversationDecorations.Provider, { value: reader },
  React.createElement(ConversationFeed, { entries, agent: 'codex', projectId: 'p', live: false, onError() {} })));
// What the feed draws, in order: a notice's line by its words, the owner's and the agent's steps by their kind.
const drawn = html => [...html.matchAll(/class="reading-system-note" role="note">([^<]*)<|class="reading-step is-(user|agent)/g)]
  .map(([, notice, step]) => notice ?? step);

test('a notice is a quiet line of its own: no avatar, name or model, and the agent’s turn it fell in goes on after it', () => {
  const ev = stream('r1');
  const model = applyEvents(emptyModel(), [state(ev, 'starting'), ev('routing.updated', { observed: { model: 'gpt-6.3-astra' } }),
    ev('session.notice', { code: 'host_rules', path: RULES }), state(ev, 'idle'), said(ev, 'u1', 'user-message', 'hi'), said(ev, 'a1', 'agent-message', 'first'),
    ev('context.compacted', { trigger: 'auto', preTokens: 180000, postTokens: 20000 }), said(ev, 'a2', 'agent-message', 'second')]).model;
  const entries = nativeEntries(model), rules = `本机 Codex 有全局规则文件 ${RULES}，它会作用于每个项目，Agentrix 无法为本会话关闭它。`;
  assert.deepEqual(entries.filter(entry => entry.notice).map(entry => [entry.id, entry.model]), [['notice:3', undefined], ['notice:7', undefined]], 'marked, and spoken by no model');
  assert.deepEqual(drawn(feed(entries)), [rules, 'user', 'agent', '上下文已压缩（自动）· 18 万 → 2 万 token · 较早的对话已整理成摘要，可以接着聊', 'agent']);
  const alone = feed(entries.slice(0, 1));
  assert.deepEqual([drawn(alone), /reading-node|reading-step-label|reading-step-model|GPT-6\.3-Astra/.test(alone)], [[rules], false], 'a session that only told it has no speaker');
  const other = stream('r2'), others = applyEvents(emptyModel(), [other('session.notice', { code: 'sign_in_route', reason: 'invalid_key' }),
    other('session.notice', { code: 'conversation_missing' }), other('item.dropped', { bytes: 73400320 })]).model;
  assert.deepEqual(drawn(feed(nativeEntries(others))).length, 3, 'every kind of notice is drawn the same way');
});

test('a notice reads clearly and quietly in both themes: the theme’s secondary ink on its soft fill, wrapped whole', () => {
  const rule = readCss('src/features/reading/reading-flow.css').rule('.reading-system-note');
  assert.deepEqual([rule.color, rule.background, rule['overflow-wrap']], ['var(--text-2)', 'var(--soft)', 'anywhere']);
  const themes = readCss('src/shared/styles/themes.css');
  const light = hex => { const [r, g, b] = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  for (const scope of [':root', ':root[data-theme="light"]']) {
    const tokens = themes.rule(scope), [ink, fill] = [light(tokens['--text-2']), light(tokens['--soft'])];
    assert.ok((Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05) >= 4.5, `${scope}: 4.5:1 or more`);
  }
});

test('the global rules file is told once: not again for the same path, again when it changed or came back after a session without one', () => {
  // A fresh copy of the module for each run: what the window was told starts empty.
  const scoped = loader(), { toldOnce } = scoped('src/features/native-session/native-notices.ts');
  const model = scoped('src/features/native-session/native-model.ts'), entries = scoped('src/features/native-session/native-entries.ts');
  const events = (session, rules, provider) => { const ev = stream(session, provider);
    return [state(ev, 'starting'), ...rules ? [ev('session.notice', { code: 'host_rules', path: rules })] : [], state(ev, 'idle')]; };
  const open = (session, rules, provider) => model.applyEvents(model.emptyModel(), events(session, rules, provider)).model;
  const told = session => entries.nativeEntries(session).filter(toldOnce(session)).length;
  const first = open('s1', RULES);
  assert.deepEqual([told(first), told(first), told(model.fromSnapshot({ lastSequence: 3, events: events('s1', RULES) }))], [1, 1, 1], 'shown, and shown again by a redraw or a new snapshot');
  assert.equal(told(open('s2', RULES)), 0, 'a new session with the same file says nothing');
  assert.equal(told(open('s3', '~/.codex/rules/global.md')), 1, 'a new path is told');
  assert.equal(told(open('s4', RULES)), 1, 'and so is the old one back');
  const tail = model.applyEvents(model.emptyModel(), [state(stream('s5'), 'idle')]).model;
  assert.deepEqual([tail.opening, open('s6', null, 'claude').opening], [null, 'none']);
  told(tail); told(open('s6', null, 'claude'));
  assert.equal(told(open('s7', RULES)), 0, 'a tail without the opening, or another CLI’s session, says nothing of Codex’s file');
  assert.equal(open('s8', null).opening, 'none'); told(open('s8', null));
  assert.equal(told(open('s9', RULES)), 1, 'a Codex session that opened without one: the file is told again when it comes back');
});
