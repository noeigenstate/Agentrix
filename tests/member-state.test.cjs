const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MARK_WORDS, memberMark, offlineWords, stuckWords } = require('../src/shared/member-state.ts');
const en = require('../electron/locales/en.json');

// The translate function the views pass: fills {names} in the Chinese key, and records every key it was asked for.
const asked = new Set();
const t = (key, values = {}) => { asked.add(key); return key.replace(/\{(\w+)\}/g, (_, name) => String(values[name])); };

test('one mark per member, the most pressing first: waiting for you, stuck or failed, working, offline, online', () => {
  const offline = { state: 'offline', reason: 'not_logged_in' };
  const cases = [
    [{ awaiting: true, stuck: true, working: true, presence: offline }, 'awaiting'],
    [{ stuck: true, working: true, presence: offline }, 'stuck'],
    [{ working: true, presence: offline }, 'working'],
    [{ presence: offline }, 'offline'],
    [{ presence: { state: 'online' } }, 'online'],
    [{}, 'online'],
    [{ presence: null }, 'online'],
  ];
  for (const [facts, mark] of cases) assert.equal(memberMark(facts), mark, JSON.stringify(facts));
  assert.deepEqual(Object.keys(MARK_WORDS).sort(), ['awaiting', 'offline', 'online', 'stuck', 'working']);
});

test('a stuck run reads in one plain sentence for each of its three reasons', () => {
  const now = 2_000_000_000_000;
  assert.equal(stuckWords({ since: now - 12 * 60_000 - 5_000, reason: 'silent', runId: 'r' }, now, t), '已 12 分钟没有动静');
  assert.equal(stuckWords({ since: now - 10_000, reason: 'silent', runId: 'r' }, now, t), '已 1 分钟没有动静', 'never 0 minutes');
  assert.equal(stuckWords({ since: now, reason: 'not_ending', runId: 'r' }, now, t), '任务已经停下，但没能正常结束');
  assert.equal(stuckWords({ since: now, reason: 'start_failed', runId: 'r' }, now, t), '没能启动');
});

test('offline reads 离线 · why for every reason main sends, with the allowance’s return time; an unknown reason is plain 离线', () => {
  const reasons = ['no_model', 'not_installed', 'cli_too_old', 'not_logged_in', 'model_unavailable', 'quota_exhausted', 'launch_cooldown', 'no_lead', 'ssh'];
  const words = reasons.map(reason => offlineWords({ state: 'offline', reason }, t));
  for (const word of words) assert.match(word, /^离线 · \S/, word);
  assert.equal(new Set(words).size, reasons.length, 'each reason has its own sentence');
  const back = new Date(2026, 11, 3, 18, 5).getTime();
  assert.equal(offlineWords({ state: 'offline', reason: 'quota_exhausted', resetsAt: back }, t), '离线 · 额度用完了，18:05 恢复');
  assert.equal(offlineWords({ state: 'offline', reason: 'from-a-newer-main' }, t), '离线');
  assert.equal(offlineWords({ state: 'offline' }, t), '离线');
});

test('every phrase the marks use has English', () => {
  for (const word of Object.values(MARK_WORDS)) t(word);
  const missing = [...asked].filter(key => typeof en[key] !== 'string');
  assert.deepEqual(missing, []);
});
