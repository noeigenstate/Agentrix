const list = values => values.map(value => '- ' + value).join('\n');
const relation = values => values.join(', ') || '—';
const { createHash } = require('node:crypto');

// Single source of truth for owner-facing reporting rules shared by every worker brief, the routing guide, and the orchestrator definition.
const REPORT_RULE = Object.freeze({
  zh: [
    '这份汇报写给主人看，用主人能看懂的直白话先说结论；本规则优先于角色定义里自带的任何输出格式：',
    '- 只说这几件事：做了或查了什么（按功能和行为说，不按文件说）；结果怎样、过没过；没过或没做成的每一项是什么现象、为什么；哪些能做、哪些不能做，各自为什么；需要主人决定什么。',
    '- 正文不写文件路径和文件清单、测试文件名、命令、函数名、变量名、接口名、代码块和 JSON；唯一例外是给主人预览的本机图片、网页、视频路径。',
    '- 不用“边界”“契约”“不变量”“接口”这类行话，改用直白话（例如“这个角色能改哪些部分”“两边约好的数据格式”）。',
    '- 别的角色或总指挥开工需要的定位细节（文件、行号、命令、数据格式）只写进交回工具的发现字段（最多 20 条、每条最多 1000 字），不写进正文。',
  ].join('\n'),
  en: [
    'Report to the owner in plain words, outcome first (overrides any role output format):',
    '- Say only: work/checks by behavior (not files); result & pass/fail; each failure\'s symptom & why; what can/cannot be done & why; owner decisions.',
    '- Omit file paths/lists, test filenames, commands, function/variable/interface names, code blocks, JSON (except local image/webpage/video preview paths).',
    '- Avoid jargon (boundary/contract/invariant/interface); say "what it may change" or "agreed data format".',
    '- Put files, lines, commands, data formats only in finish_role.findings (max 20x1000 chars).',
  ].join('\n'),
});

const REPORT_RULES_SECTION = '# Reporting rules\n\n' + REPORT_RULE.en + '\n\n' + REPORT_RULE.zh;

function permissionWords({ write, commands }) {
  return (write === 'scoped' ? 'scoped writes' : 'read-only') + ', ' + (commands ? 'commands allowed' : 'commands disabled');
}

function roleDefinitionText({ name, definition }, tools = definition.tools) {
  const { objective, upstream, downstream, doNot, inputs, workflow, output, doneWhen, escalateWhen } = definition;
  return [
    '# Role: ' + name,
    '## 1. Mission & Position\n' + list([
      'Objective: ' + objective, 'Upstream: ' + relation(upstream), 'Downstream: ' + relation(downstream),
      ...(inputs.length ? ['Trusted inputs:\n' + inputs.map(value => '  - ' + value).join('\n')] : []),
    ]),
    '## 2. Strict Boundaries\n' + list(doNot),
    '## 3. Workflow\n' + workflow.map((value, index) => (index + 1) + '. ' + value).join('\n'),
    '## 4. Output Contract\nFollow the Reporting rules below first; they override anything here. Omit introductions, pleasantries and filler summaries.\n\n' + output,
    '## Tool Permissions\n' + permissionWords(tools) + '. Follow any narrower file scope in this task.'
      + (tools.commands ? '' : ' Do not execute terminal commands, even if the CLI exposes a command tool.'),
    '## Completion and Escalation\n' + doneWhen + '\n\nStop and escalate when:\n' + list(escalateWhen),
  ].join('\n\n');
}

const roleCardKey = text => createHash('sha256').update(text).digest('hex').slice(0, 32);
const roleCardMarker = (key, text) => '<!-- agentrix:role:' + key + ' ' + Buffer.from(text).toString('base64') + ' -->';

module.exports = { REPORT_RULE, REPORT_RULES_SECTION, roleDefinitionText, permissionWords, roleCardKey, roleCardMarker };
