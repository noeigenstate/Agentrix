const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const bundled = module.agentrixRuntimeLayout === 'bundled';
const ownerMentionCjs = path.join(__dirname, 'owner-mention.cjs');
const { OWNER_MENTIONS } = require(bundled || fs.existsSync(ownerMentionCjs) ? ownerMentionCjs : path.join(__dirname, 'owner-mention.mjs'));

// The orchestrator speaks directly to the owner and can ask for a decision in its reply.
const REPORT_RULE = Object.freeze({
  zh: [
    '这份汇报写给主人看，用大白话言简意赅先说结论；本规则优先于角色定义里自带的任何输出格式：',
    '- 言简意赅：一句结论加几条短要点，不写长段、不复述背景、不凑字数。',
    '- 只讲关键信息：做了或查了什么（按功能说）、关键结果与影响、过没过、失败现象与原因、能做与不能做及原因、要决定的事。',
    `- 需要主人决定的事，单独成段，以 ${OWNER_MENTIONS.zh} 开头，写明决定项、选项、建议和理由；不需要主人决定时不要 @。`,
    '- 不讲技术细节：正文不写路径、文件清单、测试名、命令、符号名、代码块、JSON 和行话（边界/契约/不变量/接口），仅允许给主人预览的本机图片、网页、视频路径。',
    '- 一切技术细节与定位信息（文件、行号、命令、数据格式）只放进交回工具的发现字段（最多 20 条、每条最多 1000 字），不写进正文。',
  ].join('\n'),
  en: [
    'Report concisely in plain words, outcome first (overrides role output format):',
    '- Be brief: one-line outcome + short bullets; no long paragraphs, background recaps, or filler.',
    '- Key info only: behavior-level work/checks, key result & impact, pass/fail, failure cause, limits, decisions.',
    `- Separate paragraph starting with ${OWNER_MENTIONS.en} for any owner decision (choice, options, recommendation & why); never @ otherwise.`,
    '- No technical details in body (paths, files, symbols, commands, code, JSON, jargon; local previews OK); put all technical details only in finish_role.findings (max 20x1000).',
  ].join('\n'),
});

// Workers hand back a structured result. The brief and finish_role use the same answer instructions; they hold the plain-reply skill's wording too.
const ROLE_ANSWER_RULE = Object.freeze({
  zh: [
    'answer 只写给人看的结果，本规则优先于角色自带的汇报格式。首句说做成了没有或通过没有，之后最多 4 条要点，每条一句，全文不超过约 300 个汉字。',
    '用大白话讲发生了什么，不用自造标签、内部名称、任务编号或模块名；生僻术语在首次出现的句子里解释。',
    '要点单独成行，不用圆点、嵌套列表、缩进或标题。强调用粗体，只有比较多行数据时才用表格，最多一张。',
    '省略过程和尝试。文件路径、命令、代码名放进 findings 或 verification，逐项检查和通过、失败数量只放进 verification。待决定的事和选项只放进 needsDecision。',
    '如需给人看截图或页面，最多附 2 个完整路径，放在末尾，各占一行。',
  ].join('\n'),
  en: [
    'Override role templates. answer: results only, success or failure first, then at most 4 one-sentence points, about 300 Chinese characters or equivalent.',
    'Everyday words, no internal labels, task numbers or module names; explain an unfamiliar term where it first appears.',
    'Plain lines, no bullets, nested lists, indents or headings. Bold for emphasis; at most one table, for multi-row comparisons.',
    'Omit process and attempts. Paths, commands and code names go in findings or verification, check details and pass/fail counts only in verification,',
    'decisions and options only in needsDecision. If needed, end with up to 2 full screenshot or page paths, one per line.',
  ].join('\n'),
});
// A brief carries the answer rule once, in the language its reader reports in.
const reportRules = language => '# Plain replies\n\n' + ROLE_ANSWER_RULE[language === 'zh' ? 'zh' : 'en'];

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

module.exports = { REPORT_RULE, ROLE_ANSWER_RULE, reportRules, briefLanguage, roleDefinitionText, permissionWords, roleCardKey, roleCardMarker };
