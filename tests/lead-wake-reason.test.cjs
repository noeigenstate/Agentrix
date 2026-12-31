const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isNoticeText, roleEndText } = require('../electron/features/agents/lead-runs.cjs');
const { turnCompletion } = require('../electron/features/codex-app-server/events.cjs');

const id = randomUUID(), failed = { id, reason: 'error', exitCode: 1 };
const reason = detail => / Outcome: failed\.(?: Reason: (.+))?$/.exec(roleEndText({ ...failed, detail }))?.[1];

test('the wake-up for a run that failed mid-work names the cause on one line', () => {
  const usage = turnCompletion({ status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } }).error;
  for (const detail of [usage, 'spend_limit', 'Antigravity 的用量已达上限（resets in 3 hours）。请等额度恢复，或换一个模型再试。', 'The Codex usage limit has been reached.',
    "You've hit your limit · resets 11pm", '本轮因服务用量限制而停止。']) assert.match(reason(detail) ?? '', /usage or spending limit/, detail);
  for (const [detail, said] of [['Codex 请求受到限流。', /too many requests/], ['disconnected', /ended unexpectedly/], ['signal SIGKILL', /ended unexpectedly/],
    ['Codex 身份验证失败。', /sign-in/], ['输入超过上下文长度，本轮未能完成。', /context/], ['服务繁忙，本轮未能完成。', /service/], ['无法连接服务。', /network/]]) {
    assert.match(reason(detail) ?? '', said, detail);
  }
  const text = roleEndText({ ...failed, detail: usage });
  assert.ok(isNoticeText(text) && isNoticeText(`${text}\n\n${text}`), 'it still reads as a notice');
});

test('an unknown or long detail never reaches the lead, and other ends stay as they were', () => {
  const secret = 'I was editing the billing page when ';
  assert.equal(reason(secret + 'x'.repeat(250)), undefined);
  assert.equal(reason(undefined), undefined);
  const known = reason(secret + 'the usage limit was hit ' + 'y'.repeat(250));
  assert.ok(known && known.length <= 200 && !known.includes('billing'), 'fixed words only');
  assert.doesNotMatch(roleEndText({ id, reason: 'no-result', exitCode: 0, detail: 'usage limit' }), /Reason/, "a role's last words stay out");
});

test('a failed run that left text names the cause under its head line', () => {
  const text = roleEndText({ ...failed, detail: 'Codex 用量已达上限。' }, { seat: 'qa', source: 'final-text', answer: 'Half done.' });
  assert.match(text, /^\[Agentrix\] qa \([^)]+\) · failed\n\nReason: [^\n]*usage or spending limit[^\n]*\n\nHalf done\.$/);
  assert.equal(isNoticeText(text), true);
});
