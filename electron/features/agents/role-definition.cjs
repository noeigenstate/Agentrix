const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const bundled = module.agentrixRuntimeLayout === 'bundled';
const ownerMentionCjs = path.join(__dirname, 'owner-mention.cjs');
const { OWNER_MENTIONS } = require(bundled || fs.existsSync(ownerMentionCjs) ? ownerMentionCjs : path.join(__dirname, 'owner-mention.mjs'));

// The reading view also gets the opening even without a routing note. Keep it safe in a TOML string.
const REPLY_OPENING = 'Result or action first. No itemized recap.';
const OWNER_FORMATS = [
  REPLY_OPENING,
  'Only what affects decisions. 1 idea per short plain sentence. Numbers over adjectives.',
  'Short? Plain text. Tables only to compare 3+. ```mermaid only for flows >2 sentences.',
  '≤1 callout. Line 1 just > [!NOTE] (or TIP/IMPORTANT/WARNING/CAUTION).',
  'Color few keywords, tight inline ==key== !!risk!! ++done++ ??decide??',
].join('\n');
const OWNER_CHAT_RULE = 'Owner chat only, except code/commits/files/briefs/fixed formats.\n' + OWNER_FORMATS;

// The orchestrator speaks directly to the owner and can ask for a decision in its reply.
const REPORT_RULE = Object.freeze({
  zh: [
    '用大白话先说结论或主人要做的事。只写影响决定的内容，不逐条复述细节和过程。技术细节只放进交回工具的发现字段，可附本机预览路径。',
    `需要主人决定的事单独成段，以 ${OWNER_MENTIONS.zh} 开头，写明选项、建议和理由。不需要主人决定时不要 @。`,
    OWNER_CHAT_RULE,
  ].join('\n'),
  en: [
    'Technical details only in finish_role.findings. Local preview paths are OK.',
    `Start a paragraph with ${OWNER_MENTIONS.en} only for decisions (options, recommendation, why).`,
    OWNER_CHAT_RULE,
  ].join('\n'),
});

// Only the chat reply can use visual marks. The other finish_role fields are read by the lead and tools.
const OWNER_ANSWER = 'Plain except reply_owner/finish_role.answer';
const ROLE_ANSWER_RULE = Object.freeze({
  zh: [
    'answer 只报结果，优先于角色模板。首句说做成了没有或通过没有。回复主人最多 4 条，每条一句，约 300 个汉字以内。',
    '用大白话，不用自造标签、内部名称、任务编号或模块名。生僻术语首次即解释。',
    '省略过程和尝试。文件路径、命令、代码名放进 findings 或 verification。逐项检查和通过、失败数量只放进 verification。待决定的事和选项只放进 needsDecision。',
    '截图或页面最多附 2 个完整路径，末尾各占一行。',
    OWNER_ANSWER + '.',
  ].join('\n'),
  en: [
    'Override templates. Pass/fail first. Define jargon. No internal IDs/names.',
    'Keep paths/commands/code in findings/verification, checks/counts in verification, decisions/options in needsDecision.',
    'End ≤2 full preview paths, 1/line.',
    OWNER_ANSWER + ' (≤4 points, ~300 Chinese chars).',
  ].join('\n'),
});

// A role card or shared brief can already carry the owner's report rule.
function reportRules(language, ...context) {
  const rule = ROLE_ANSWER_RULE[language === 'zh' ? 'zh' : 'en'];
  const hasFormats = context.some(text => text?.includes(OWNER_FORMATS));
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

module.exports = { REPLY_OPENING, OWNER_CHAT_RULE, REPORT_RULE, ROLE_ANSWER_RULE, reportRules, briefLanguage, roleDefinitionText, permissionWords, roleCardKey, roleCardMarker };
