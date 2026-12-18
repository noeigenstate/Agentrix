const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const bundled = module.agentrixRuntimeLayout === 'bundled';
const ownerMentionCjs = path.join(__dirname, 'owner-mention.cjs');
const { OWNER_MENTIONS } = require(bundled || fs.existsSync(ownerMentionCjs) ? ownerMentionCjs : path.join(__dirname, 'owner-mention.mjs'));

// The startup note and guide include the examples' meanings. Briefs need only the syntax.
const FLOWS = 'Prefer ```mermaid for flows/causes';
const CALLOUTS = 'Quote line 1 is just > [!NOTE] (blue info), [!TIP] (green done), [!IMPORTANT] (accent key), [!WARNING] (amber risk) or [!CAUTION] (red block).';
const COLORS = 'Color key words only, tight on one line. ==key== !!risk!! ++done++ ??decide??.';
const OWNER_CHAT_RULE = [
  'Owner chat only. Exclude code, commit messages, files, role briefs and fixed formats.',
  FLOWS + ' beyond 1–2 sentences. Use Markdown tables for comparing 3+ items, lists or before/after data.',
  CALLOUTS,
  COLORS + ' **Bold** is plain.',
].join('\n');

// The orchestrator speaks directly to the owner and can ask for a decision in its reply.
const REPORT_RULE = Object.freeze({
  zh: [
    '用大白话先说结论，简述影响、验证结果、失败原因和限制。技术细节只放进交回工具的发现字段，可附本机预览路径。',
    `需要主人决定的事单独成段，以 ${OWNER_MENTIONS.zh} 开头，写明选项、建议和理由。不需要主人决定时不要 @。`,
    OWNER_CHAT_RULE,
  ].join('\n'),
  en: [
    'Plain result first. Technical details in finish_role.findings.',
    `Start a paragraph with ${OWNER_MENTIONS.en} only for decisions (options, recommendation, why).`,
    OWNER_CHAT_RULE,
  ].join('\n'),
});

// Only the chat reply can use visual marks. The other finish_role fields are read by the lead and tools.
const OWNER_ANSWER = 'Plain except owner chat (reply_owner, finish_role.answer).';
const OWNER_FORMATS = [FLOWS + '. Tables for comparisons.', CALLOUTS.replace(/ \([^)]+\)/g, ''), COLORS].join('\n');
const ROLE_ANSWER_RULE = Object.freeze({
  zh: [
    'answer 只写给人看的结果，本规则优先于角色自带的汇报格式。首句说做成了没有或通过没有，直接答复主人时正文最多 4 条要点，每条一句，全文不超过约 300 个汉字。',
    '用大白话讲发生了什么，不用自造标签、内部名称、任务编号或模块名；生僻术语在首次出现的句子里解释。',
    '省略过程和尝试。文件路径、命令、代码名放进 findings 或 verification，逐项检查和通过、失败数量只放进 verification。待决定的事和选项只放进 needsDecision。',
    '如需给人看截图或页面，最多附 2 个完整路径，放在末尾，各占一行。',
    OWNER_ANSWER,
  ].join('\n'),
  en: [
    'Override templates. Results only. Pass/fail first.',
    'Plain words. Define jargon on first use. No internal labels, task IDs or module names.',
    'Paths/commands/code names in findings/verification. Checks, pass/fail counts only in verification. Decisions/options only in needsDecision.',
    'May end with ≤2 full screenshot/page paths, one per line.',
    OWNER_ANSWER + ' Add ≤4 one-sentence points (~300 Chinese chars).',
  ].join('\n'),
});

// A role card or shared brief can already carry the owner's report rule.
function reportRules(language, ...context) {
  const rule = ROLE_ANSWER_RULE[language === 'zh' ? 'zh' : 'en'];
  const hasFormats = context.some(text => text?.includes(OWNER_CHAT_RULE) || text?.includes(OWNER_FORMATS));
  return '# Plain replies\n\n' + rule + (hasFormats ? '' : '\n' + OWNER_FORMATS);
}

// The language a task is written in: Chinese when CJK characters make up at least a fifth of its letters once code,
// paths and links are left out, English when other letters do, and null when no letter is left (code or an image only).
function briefLanguage(text) {
  // Paths and links are runs of printable ASCII: Chinese prose has no spaces to end them at.
  const prose = String(text ?? '').replace(/```[\s\S]*?```|`[^`\n]*`|[!-~]*[\\/][!-~]*/g, ' ');
  const cjk = prose.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
  const latin = prose.match(/\p{Script=Latin}/gu)?.length ?? 0;
  if (!cjk && !latin) return null;
  return cjk * 5 >= cjk + latin ? 'zh' : 'en';
}

const permissionWords = access => access === 'all' ? 'full project writes' : access === 'scoped' ? 'scoped writes' : 'read-only';

// The card a role receives: its description as written and its tier. The common rules follow it in the brief.
function roleDefinitionText({ name, definition }) {
  const { description, access } = definition;
  const note = access === 'read' ? '.' : '. Follow any narrower file scope in this task.';
  return ['# Role: ' + name, description, '## Permissions\n' + permissionWords(access) + note].join('\n\n');
}

const roleCardKey = text => createHash('sha256').update(text).digest('hex').slice(0, 32);
const roleCardMarker = (key, text) => '<!-- agentrix:role:' + key + ' ' + Buffer.from(text).toString('base64') + ' -->';

module.exports = { OWNER_CHAT_RULE, REPORT_RULE, ROLE_ANSWER_RULE, reportRules, briefLanguage, roleDefinitionText, permissionWords, roleCardKey, roleCardMarker };
