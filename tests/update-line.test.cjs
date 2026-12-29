const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { isNoticeText } = require('../electron/features/agents/lead-runs.cjs');

// The notices' words are read with the window's language, which the page's root carries.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const load = rendererLoader({ '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './Markdown': {} },
  /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const { applyEvents, emptyModel, fromSnapshot } = load('src/features/native-session/native-model.ts');
const { nativeEntries, sentTexts } = load('src/features/native-session/native-entries.ts');
const { isNotice } = load('src/features/native-session/native-notices.ts');
const { opensRound } = load('src/features/reading/result-round.ts');
load('src/shared/i18n.ts').applyLanguage('zh');

// The words of electron/app/carry-on.cjs, which main knows again in a history that is read back (isNoticeText).
const NOTICE = "[Agentrix] Kapelo was updated from 1.7.5-beta.3 to 1.7.5 and reopened. Go on with the unfinished work and the standing orders of this conversation. "
  + "The owner's latest words come before this notice: if they say to stop or not to go on, do not go on. Scheduled jobs of the earlier process are gone: set them again if they "
  + 'are still wanted. If nothing is left to do, say so in one line.';
const LINE = 'Kapelo 已从 1.7.5-beta.3 更新到 1.7.5，接着做';
const item = (sequence, itemId, kind, text, content = {}) => ({ schemaVersion: 1, eventId: `e${sequence}`, sequence, connectionEpoch: 'e', provider: 'claude', transport: 'claude-sdk',
  projectId: 'p', terminalId: 't', runtimeSessionId: 'r', receivedAtMs: sequence, occurredAtMs: sequence, replay: false, type: 'item.upsert', itemId,
  payload: { kind, status: 'completed', content: { text, ...content } } });
const told = (text, content = { internal: true }) => [item(1, 'u1', 'user-message', '做结算页'), item(2, 'a1', 'agent-message', '先做一半。'), item(3, 'n1', 'user-message', text, content),
  item(4, 'a2', 'agent-message', '接着做完了。')];
const entriesOf = events => nativeEntries(applyEvents(emptyModel(), events).model);
const lines = entries => entries.filter(entry => entry.notice).map(entry => entry.text);

test('the notice of an update shows as one line under it, before the reply, live and read again alike', () => {
  assert.ok(isNoticeText(NOTICE), 'the words main writes');
  const events = told(NOTICE), entries = entriesOf(events), again = nativeEntries(fromSnapshot({ lastSequence: 4, events: events.map(event => ({ ...event, replay: true })) }));
  for (const read of [entries, again]) assert.deepEqual(read.map(entry => [entry.role, entry.internal ? 'hidden' : entry.text]),
    [['user', '做结算页'], ['assistant', '先做一半。'], ['user', 'hidden'], ['assistant', LINE], ['assistant', '接着做完了。']]);
  assert.ok(isNotice(entries[3]), 'no part of the round’s result');
  assert.equal(opensRound(entries, 2), true, 'the reply to it is still a round of its own');
  assert.deepEqual(sentTexts(entries, []), ['做结算页'], 'nothing the owner sent');
});

test('one record gives one line of one identity, so a finished conversation is not drawn again', () => {
  const { model } = applyEvents(emptyModel(), told(NOTICE)), next = applyEvents(model, [item(5, 'a3', 'agent-message', '还有一句。')]).model;
  assert.equal(nativeEntries(next)[3], nativeEntries(model)[3]);
});

test('every other notice stays hidden, and so do the same words quoted in one or written by the owner', () => {
  const role = '[Agentrix] CI watch abcdef1 main: passed. Check it with sync_ci and report to the owner.';
  for (const text of [role, `${role} ${NOTICE}`, '[Agentrix] Kapelo was updated.']) assert.deepEqual(lines(entriesOf(told(text))), [], text);
  assert.deepEqual(lines(entriesOf(told(NOTICE, {}))), []);
});
