const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const bundled = module.agentrixRuntimeLayout === 'bundled';
const ownerMentionCjs = path.join(__dirname, 'owner-mention.cjs');
const { OWNER_MENTIONS } = require(bundled || fs.existsSync(ownerMentionCjs) ? ownerMentionCjs : path.join(__dirname, 'owner-mention.mjs'));

// Single source of truth for owner-facing reporting rules shared by every worker brief, the routing guide, and the orchestrator definition.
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

const REPORT_RULES_SECTION = '# Reporting rules\n\n' + REPORT_RULE.en + '\n\n' + REPORT_RULE.zh;

const permissionWords = access => access === 'all' ? 'full project writes' : access === 'scoped' ? 'scoped writes' : 'read-only';

// The card a role receives: its description as written and its tier. The common rules follow it in the brief.
function roleDefinitionText({ name, definition }) {
  const { description, access } = definition;
  const note = access === 'read' ? '.' : '. Follow any narrower file scope in this task.';
  return ['# Role: ' + name, description, '## Permissions\n' + permissionWords(access) + note].join('\n\n');
}

const roleCardKey = text => createHash('sha256').update(text).digest('hex').slice(0, 32);
const roleCardMarker = (key, text) => '<!-- agentrix:role:' + key + ' ' + Buffer.from(text).toString('base64') + ' -->';

module.exports = { REPORT_RULE, REPORT_RULES_SECTION, roleDefinitionText, permissionWords, roleCardKey, roleCardMarker };
