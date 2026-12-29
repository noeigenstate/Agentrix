const { claudeOwnRecord } = require('./agent-actions.cjs');
const { messageText, promptText, promptCommand } = require('./prompt-queue.cjs');
// Keep terminal history and SDK replay on one provenance and wrapper rule.
const MAX_TEXT = 60000;
// The line a text cut for size ends with, the one oversized-record.cjs writes; the feed says it in the reader's language.
const TEXT_OMITTED = '（内容过大，其余部分已省略）';
const WRAPPER_TAG = 'system-reminder|environment_context|user_instructions|command-name|command-message|command-args'
  + '|local-command-stdout|local-command-stderr|local-command-caveat|task-notification|user-prompt-submit-hook';
// An attribute never holds '<': reading on past it would make a long run of unclosed tags take seconds.
const OPEN_WRAPPER = new RegExp(`<(${WRAPPER_TAG})(?:[ \\t][^<>\\r\\n]*)?>`, 'y');
const ANY_WRAPPER = new RegExp(`<(${WRAPPER_TAG})(?:[ \\t][^<>\\r\\n]*)?>`);
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const PASTED = /<\/?pasted_content\b[^<>]*>\n?/g;

function matchWrapperBlock(source, start, failed) {
  let cursor = start;
  const seen = [];
  while (true) {
    OPEN_WRAPPER.lastIndex = cursor;
    const open = OPEN_WRAPPER.exec(source);
    if (!open) {
      for (const [tag, closeIndex] of seen) if (closeIndex > (failed.get(tag) ?? -1)) failed.set(tag, closeIndex);
      return -1;
    }
    const tag = open[1], afterOpen = OPEN_WRAPPER.lastIndex;
    if ((failed.get(tag) ?? -1) >= afterOpen) return -1;
    const closeTag = `</${tag}>`, closeIndex = source.indexOf(closeTag, afterOpen);
    if (closeIndex < 0) return source.length;
    seen.push([tag, closeIndex]);
    cursor = closeIndex + closeTag.length;
    while (cursor < source.length && (source[cursor] === ' ' || source[cursor] === '\t')) cursor++;
    if (cursor === source.length) return cursor;
    if (source[cursor] === '\n') return cursor + 1;
    if (source[cursor] === '\r') return source[cursor + 1] === '\n' ? cursor + 2 : cursor + 1;
  }
}

// Strip only program-injected wrapper blocks occupying whole lines outside Markdown code blocks;
// an unclosed injected wrapper at line start drops to the end so truncated injections cannot leak.
function stripWrappers(source) {
  if (!source.includes('<') || !ANY_WRAPPER.test(source)) return source;
  const out = [], failed = new Map();
  let pos = 0, fence = null, afterWrapper = false;
  while (pos < source.length) {
    const nl = source.indexOf('\n', pos), next = nl < 0 ? source.length : nl + 1;
    const lineEnd = nl < 0 ? source.length : source[nl - 1] === '\r' ? nl - 1 : nl;
    const line = source.slice(pos, lineEnd);
    if (fence) {
      out.push(source.slice(pos, next));
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null;
      pos = next;
      continue;
    }
    const openFence = FENCE_OPEN.exec(line);
    if (openFence && (openFence[1][0] === '~' || !openFence[2].includes('`'))) {
      fence = { char: openFence[1][0], len: openFence[1].length };
      afterWrapper = false;
      out.push(source.slice(pos, next));
      pos = next;
      continue;
    }
    let tagStart = pos;
    if (afterWrapper) while (tagStart < lineEnd && (source[tagStart] === ' ' || source[tagStart] === '\t')) tagStart++;
    else while (tagStart < lineEnd && tagStart - pos < 3 && source[tagStart] === ' ') tagStart++;
    if (tagStart < lineEnd && source[tagStart] === '<') {
      const end = matchWrapperBlock(source, tagStart, failed);
      if (end >= 0) { afterWrapper = true; pos = end; continue; }
    }
    afterWrapper = false;
    out.push(source.slice(pos, next));
    pos = next;
  }
  return out.join('');
}

const clean = (text, limit = MAX_TEXT) => stripWrappers(String(text || ''))
  .replace(PASTED, '')
  .replace(/\[Image #\d+\]\s?/g, '')
  .trim()
  .slice(0, limit)
  .trim();
const claudeApiError = record => record?.type === 'assistant' && (record.isApiErrorMessage === true || typeof record.error === 'string');
const BILLING_REJECTION = '服务端拒绝了这次请求：余额不足。如果你确认有余额，请核对这个 key 所属的组织。';
// What stopped a request, by Claude Code's own error name or its words. No connection comes first: it is reported under several names.
const API_ERROR_KINDS = [
  ['network', '', /unable to connect to api|connection error|request timed out|fetch failed|proxy authentication|\bE(?:CONN[A-Z]+|NOTFOUND|AI_AGAIN|TIMEDOUT|HOSTUNREACH)\b/i],
  ['sign_in', 'authentication_failed', /not logged in|please run \/login|oauth token (?:has )?expired/i],
  ['model', 'model_not_found', /issue with the selected model/i],
  ['overloaded', 'overloaded', /\boverloaded\b|\bat capacity\b|API Error: 529\b/i],
  ['server', 'server_error', /API Error: 5\d\d\b/i],
];
const API_ERROR_WORDS = {
  network: 'Claude Code 连接不上服务。请检查网络或代理后再发送。',
  sign_in: 'Claude 尚未登录或身份验证失败。',
  model: 'Claude Code 用不了所选的模型。请换一个模型后再发送。',
  overloaded: 'Claude 服务繁忙，Claude Code 没能完成这一轮。请稍后再发送。',
  server: 'Claude 服务暂时出错，Claude Code 没能完成这一轮。请稍后再发送。',
};
function apiErrorKind(record) {
  const text = messageText(record.message?.content);
  return API_ERROR_KINDS.find(([, name, words]) => name === record.error || words.test(text))?.[0] ?? null;
}
function apiErrorText(record) {
  const text = clean(messageText(record.message?.content));
  if (record.error === 'billing_error') return BILLING_REJECTION;
  // The terminal has no structured result/notice stream. Keep the CLI's readable notices, including reset words,
  // but never render a raw API error body or machine code as an assistant reply.
  if (/^(?:You've hit your limit|Not logged in|Credit balance is too low|Prompt is too long)\b/i.test(text) && !/[{}]/.test(text)) return text;
  if (/enforced_spend_limit_reached|You have reached your specified API usage limits/i.test(text)) return 'API 用量已达上限。';
  if (record.error === 'rate_limit') return 'API 请求受到限流。';
  if (/prompt.{0,12}too long|context.{0,12}(?:long|limit)/i.test(text)) return '输入超过上下文长度，本轮未能完成。';
  return API_ERROR_WORDS[apiErrorKind(record)] ?? 'API 请求失败，本轮未能完成。';
}
function claudeText(record, limit) {
  if (!record || record.isSidechain || record.parent_tool_use_id || record.isMeta || record.is_meta || claudeOwnRecord(record) || claudeApiError(record)) return null;
  if (record.type === 'user') {
    const original = promptText(record.message?.content, record);
    return original === null ? null : promptCommand(original) || clean(original, limit);
  }
  return record.type === 'assistant' ? clean(messageText(record.message?.content), limit) : null;
}
module.exports = { MAX_TEXT, TEXT_OMITTED, clean, claudeText, claudeApiError, apiErrorText, apiErrorKind, API_ERROR_WORDS, BILLING_REJECTION };
