const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { ConversationLog, claudeConversation, codexConversation } = require('../electron/conversation.cjs');

// Every speaker of a conversation is named by its role and marked by the maker of the model that spoke: in conductor mode the main
// conversation is the 总指挥's, a sub-agent's split is its role's, and outside conductor mode the model's own name stands in; an unknown
// model falls back to the CLI's name and mark. Each reply keeps the model it was spoken by.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
let team = { names: new Map(), conductor: false, lead: null };
const load = rendererLoader({
  '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) },
  './useSeatNames.ts': { useSeatNames: () => team.names, useTeam: () => team },
}, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const i18n = load('src/shared/i18n.ts');
const { modelBrand, speakerOf } = load('src/shared/speaker.ts');
const { ConversationFeed } = load('src/features/reading/ConversationFeed.tsx');
const { applyEvents, emptyModel } = load('src/features/native-session/native-model.ts');
const { nativeEntries } = load('src/features/native-session/native-entries.ts');

before(() => i18n.applyLanguage('zh'));

const lead = { names: new Map([['lead', { name: '总指挥', custom: false }], ['frontend', { name: '前端', custom: false }]]), conductor: true, lead: 'lead' };
const at = minute => new Date(2026, 10, 30, 9, minute).getTime();
const user = (id, minute, extra = {}) => ({ id, at: at(minute), role: 'user', text: `ask ${id}`, ...extra });
const reply = (id, minute, model) => ({ id, at: at(minute), role: 'assistant', text: `reply ${id}`, ...(model ? { model } : {}) });
const tool = (id, minute, model) => ({ id, at: at(minute), role: 'tool', ...(model ? { model } : {}),
  tool: { kind: 'command', tool: 'Bash', target: 'npm test', detail: '', done: true, failed: false } });
const feed = (entries, props = {}) => renderToStaticMarkup(React.createElement(ConversationFeed,
  { entries, agent: 'claude', projectId: 'p', live: false, onError() {}, ...props }));
// The speakers' heads in order: the name, its quieter model part (absent when none) and the mark drawn in the node.
const heads = html => [...html.matchAll(/<span class="reading-node"[^>]*>(.*?)<\/span><div class="reading-step-body"><div class="reading-step-head">(.*?)<\/div>/g)]
  .map(([, node, head]) => ({ mark: /agent-brand-(?!icon)(\w+)/.exec(node)?.[1] ?? null, name: /reading-step-label"[^>]*>([^<]*)</.exec(head)?.[1],
    model: /reading-step-model"[^>]*>([^<]*)</.exec(head)?.[1] ?? null }));

test('a model is marked by its maker whichever CLI runs it, and an unknown model has no mark of its own', () => {
  for (const model of ['claude-fable-5-2', 'claude-opus-5-5[1m]', 'Opus 5.5', 'sonnet', 'agy:claude-sonnet-5-5']) assert.equal(modelBrand(model), 'anthropic', model);
  for (const model of ['gpt-6.2-sol', 'gpt-6.1-codex', 'agy:gpt-oss-120b']) assert.equal(modelBrand(model), 'openai', model);
  for (const model of ['gemini-4-neon', 'agy:gemini-4-neon']) assert.equal(modelBrand(model), 'antigravity', model);
  for (const model of ['mystery-1', '', null, undefined]) assert.equal(modelBrand(model), null, String(model));
});

test('a speaker is named by its role with the model beside it, by the model alone without a role, and by the CLI when neither is known', () => {
  assert.deepEqual(speakerOf('总指挥', 'claude-fable-5-2', 'Claude Code'), { name: '总指挥', detail: 'Fable 5.2' });
  assert.deepEqual(speakerOf(null, 'claude-fable-5-2', 'Claude Code'), { name: 'Fable 5.2', detail: null });
  assert.deepEqual(speakerOf('前端', null, 'Codex'), { name: '前端', detail: null });
  assert.deepEqual(speakerOf(null, null, 'Codex'), { name: 'Codex', detail: null });
});

test('Claude replies and steps keep the model that wrote them; Claude Code\'s own synthetic records name none', () => {
  const log = new ConversationLog();
  const record = (uuid, model, content) => ({ type: 'assistant', uuid, timestamp: new Date(at(1)).toISOString(), message: { model, content } });
  claudeConversation(log, record('r1', 'claude-fable-5-2', [{ type: 'text', text: 'hello' }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }]), '/work');
  claudeConversation(log, record('r2', '<synthetic>', [{ type: 'text', text: 'no model' }]), '/work');
  assert.deepEqual(log.list.map(entry => [entry.role, entry.model]), [['assistant', 'claude-fable-5-2'], ['tool', 'claude-fable-5-2'], ['assistant', undefined]]);
});

test('Codex replies and steps keep the model of the turn they were spoken in, also after the model changes', () => {
  const log = new ConversationLog(), stamp = new Date(at(1)).toISOString();
  const said = (id, text) => codexConversation(log, { type: 'event_msg', timestamp: stamp,
    payload: { type: 'item_completed', item: { type: 'AgentMessage', id, content: [{ type: 'Text', text }] } } }, '/work');
  codexConversation(log, { type: 'session_meta', timestamp: stamp, payload: { cwd: '/work' } }, '/work');
  said('m0', 'before any turn');
  codexConversation(log, { type: 'turn_context', timestamp: stamp, payload: { turn_id: 't1', model: 'gpt-6.2-sol', cwd: '/work' } }, '/work');
  said('m1', 'first');
  codexConversation(log, { type: 'response_item', timestamp: stamp, payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: JSON.stringify({ command: ['ls'] }) } }, '/work');
  codexConversation(log, { type: 'turn_context', timestamp: stamp, payload: { turn_id: 't2', model: 'gpt-6.1-codex', cwd: '/work' } }, '/work');
  said('m2', 'second');
  assert.deepEqual(log.list.map(entry => [entry.id, entry.model]), [['a:m0', undefined], ['a:m1', 'gpt-6.2-sol'], [log.list[2].id, 'gpt-6.2-sol'], ['a:m2', 'gpt-6.1-codex']]);
  assert.equal(log.list[2].role, 'tool');
});

test('a native session\'s replies keep the model routing reported when they began; a later switch names only later ones', () => {
  let sequence = 0;
  const event = (type, payload, itemId) => ({ type, payload, itemId, runtimeSessionId: 's', connectionEpoch: 'e', provider: 'claude', transport: 'sdk',
    sequence: ++sequence, turnId: 't', occurredAtMs: at(sequence), receivedAtMs: at(sequence) });
  const routing = model => event('routing.updated', { declared: { model: null }, effective: { model }, observed: { model } });
  const { model } = applyEvents(emptyModel(), [
    event('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'before routing' } }, 'i0'),
    routing('claude-fable-5-2'),
    event('item.upsert', { kind: 'agent-message', status: 'running', content: { text: 'first' } }, 'i1'),
    event('item.upsert', { kind: 'tool', status: 'completed', content: { name: 'Bash', input: { command: 'ls' } } }, 'i2'),
    routing('claude-opus-5-5'),
    event('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'first, done' } }, 'i1'),
    event('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'second' } }, 'i3'),
  ]);
  assert.deepEqual(nativeEntries(model).map(entry => [entry.id, entry.model]),
    [['i0', undefined], ['i1', 'claude-fable-5-2'], ['i2', 'claude-fable-5-2'], ['i3', 'claude-opus-5-5']]);
});

test('in conductor mode the main conversation speaks as 总指挥, each reply marked by its own model and named quietly beside the role', () => {
  team = lead;
  const html = feed([user('u1', 1), reply('a1', 2, 'claude-fable-5-2'), user('u2', 3), reply('a2', 4, 'gpt-6.2-sol'), user('u3', 5), tool('t3', 6)]);
  assert.deepEqual(heads(html).filter(head => head.name !== '你'), [
    { mark: 'claude', name: '总指挥', model: 'Fable 5.2' },
    { mark: 'codex', name: '总指挥', model: 'GPT-6.2-Sol' },
    // A turn whose records name no model speaks with the nearest model known before it, never a guess from the CLI.
    { mark: 'codex', name: '总指挥', model: 'GPT-6.2-Sol' },
  ]);
  assert.doesNotMatch(html, /reading-step-label">Claude Code</);
  assert.match(html, /<span class="reading-step-model" title="GPT-6.2-Sol">GPT-6.2-Sol<\/span><time/, 'the model sits between the role and the time, its full name on hover');
});

test('outside conductor mode a reply is named by its model, and without a known model by the CLI with its own mark', () => {
  team = { ...lead, conductor: false };
  assert.deepEqual(heads(feed([user('u1', 1), reply('a1', 2, 'claude-fable-5-2')])).at(-1), { mark: 'claude', name: 'Fable 5.2', model: null });
  assert.deepEqual(heads(feed([user('u1', 1), reply('a1', 2)])).at(-1), { mark: 'claude', name: 'Claude Code', model: null });
  team = lead;
  assert.deepEqual(heads(feed([user('u1', 1), reply('a1', 2)], { agent: 'codex' })).at(-1), { mark: 'codex', name: '总指挥', model: null });
});

test('a sub-agent\'s split speaks as its role, with the model its call reports when its records name none', () => {
  team = lead;
  const html = feed([user('u1', 1, { sender: { kind: 'planner', agent: 'claude', model: 'claude-fable-5-2' } }), reply('a1', 2)],
    { agent: 'codex', role: '前端', model: 'gpt-6.2-sol' });
  assert.deepEqual(heads(html), [
    // The lead that wrote the brief speaks as 总指挥 with its own model.
    { mark: 'claude', name: '总指挥', model: 'Fable 5.2' },
    { mark: 'codex', name: '前端', model: 'GPT-6.2-Sol' },
  ]);
});

test('English names the lead by its role\'s English name', () => {
  i18n.applyLanguage('en');
  try {
    team = lead;
    const [head] = heads(feed([reply('a1', 2, 'claude-fable-5-2')]));
    assert.equal(head.model, 'Fable 5.2');
    assert.notEqual(head.name, '总指挥');
    assert.match(head.name, /^[\x20-\x7e]+$/, head.name);
  } finally { i18n.applyLanguage('zh'); }
});
