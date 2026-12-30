const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { isNoticeText } = require('../electron/features/agents/lead-runs.cjs');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const load = rendererLoader({ '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './Markdown': {} }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const { fromSnapshot } = load('src/features/native-session/native-model.ts');
const { nativeEntries } = load('src/features/native-session/native-entries.ts');
load('src/shared/i18n.ts').applyLanguage('zh');

// The words of electron/app/carry-on.cjs noticeText.
const REST = "Go on with the unfinished work and the standing orders of this conversation. The owner's latest words come before this notice: if they say to stop or not to go on, "
  + 'do not go on. Check your scheduled jobs: some may be gone, so set again those still wanted. If nothing is left to do, say so in one line.';
const linesOf = (text, internal) => nativeEntries(fromSnapshot({ lastSequence: 1, events: [{ schemaVersion: 1, eventId: 'e1', sequence: 1, connectionEpoch: 'e', provider: 'claude',
  transport: 'claude-sdk', projectId: 'p', terminalId: 't', runtimeSessionId: 'r', receivedAtMs: 1, occurredAtMs: 1, replay: true, type: 'item.upsert', itemId: 'n1',
  payload: { kind: 'user-message', status: 'completed', content: { text, internal } } }] })).filter(entry => entry.notice).map(entry => entry.text);

test('a replayed notice says whether the update was installed, and the owner’s own words never do', () => {
  for (const [head, line] of [
    ['[Agentrix] An update of Kapelo was not installed, so it reopened as 1.7.5-beta.3. ', '更新没有装上，Kapelo 仍是 1.7.5-beta.3，接着做'],
    ['[Agentrix] Kapelo was updated from 1.7.5-beta.3 to 1.7.5 and reopened. ', 'Kapelo 已从 1.7.5-beta.3 更新到 1.7.5，接着做'],
  ]) {
    assert.ok(isNoticeText(head + REST), head);
    assert.deepEqual([linesOf(head + REST, true), linesOf(head + REST, false)], [[line], []]);
  }
});
