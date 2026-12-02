// The one way the window words how long ago something happened (the project card's completion, the Agent tab's members and group chat).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const { knownTime, relativeTime, relativeTimeChange } = rendererLoader({ './i18n': { t: fill, currentLanguage: () => 'zh' } })('src/shared/time.ts');
const NOW = new Date(2030, 4, 5, 12).getTime(), MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

test('no time, 0 or a negative time is no time: no words and nothing to wake for, never an age counted from 1970', () => {
  for (const at of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(knownTime(at), null, `${at}`);
    assert.equal(relativeTime(at, NOW), '', `${at}`);
    assert.equal(relativeTimeChange(at, NOW), null, `${at}`);
  }
  assert.equal(knownTime(NOW), NOW);
});

test('within an hour minutes, then hours, then one day, then the date', () => {
  assert.equal(relativeTime(NOW - 3_000, NOW), '刚刚');
  assert.equal(relativeTime(NOW - 25_000, NOW), '25 秒前');
  assert.equal(relativeTime(NOW - 42 * MINUTE, NOW), '42 分钟前');
  assert.equal(relativeTime(NOW - 5 * HOUR - MINUTE, NOW), '5 小时前');
  assert.equal(relativeTime(NOW - DAY, NOW), '1 天前');
  assert.equal(relativeTime(NOW - 47 * HOUR, NOW), '1 天前');
  const old = NOW - 498_944 * HOUR;
  assert.equal(relativeTime(old, NOW), new Date(old).toLocaleDateString('zh-CN'), 'long ago is a date, never a count of hours');
  assert.doesNotMatch(relativeTime(NOW - 2 * DAY, NOW), /前/);
});

test('the words wake once a day at most past a day, and never once they are a date', () => {
  assert.equal(relativeTimeChange(NOW - DAY - HOUR, NOW), DAY - HOUR, 'one day ago turns into a date at the end of the second day');
  assert.notEqual(relativeTime(NOW - DAY - HOUR, NOW + DAY - HOUR), relativeTime(NOW - DAY - HOUR, NOW));
  assert.equal(relativeTime(NOW - DAY - HOUR, NOW + DAY - HOUR - 1), '1 天前');
  assert.equal(relativeTimeChange(NOW - 3 * DAY, NOW), null);
});
