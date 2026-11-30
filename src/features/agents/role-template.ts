import type { RoleDefinition } from '../../shared/types';

// A Markdown form any AI can fill in for a new role, and a tolerant reader for what the AI sends back.
// The pasted reply is only ever read as text: nothing in it is run, rendered or fetched.

export type RoleTemplateLanguage = 'zh' | 'en';
export type RoleField = keyof RoleDefinition;
export type RoleTemplateMember = { id: string; name: string };
export type ParsedRole = { definition: Partial<RoleDefinition>; name?: string; missing: RoleField[]; clipped: (RoleField | 'name')[] };

// Limits from .test-output/plans/role-definition-contract.md: characters for text, [items, characters each] for lists.
export const ROLE_TEMPLATE_LIMITS = { name: 12, objective: 120, output: 600, doneWhen: 200 } as const;
const LIST_LIMITS = { upstream: [6, 32], downstream: [6, 32], doNot: [8, 80], inputs: [6, 80], workflow: [6, 100], escalateWhen: [6, 80] } as const;
const FIELDS: RoleField[] = ['objective', 'upstream', 'downstream', 'inputs', 'doNot', 'workflow', 'output', 'tools', 'doneWhen', 'escalateWhen'];
const MAX_INPUT = 100_000;

const TEXT = {
  zh: {
    intro: ['请按下面的格式为我的项目写一个角色。只输出这份 Markdown，不要多余的话。',
      '保留标题和冒号前的字段名，把方括号里的提示换成内容，长度不要超过提示里写的上限。'],
    example: '下面已经填了这个角色现在的内容，请在它的基础上改写。',
    members: '团队成员（上游、下游只能从这里选，写括号前的 ID）：',
    role: '角色', titles: ['核心使命与协作位置', '职责红线（严禁越界）', '标准执行步骤', '输出契约', '工具权限', '完工与上报'],
    labels: { objective: '唯一目标', upstream: '上游输入', downstream: '下游交接', inputs: '只信任的输入', write: '修改文件', commands: '执行命令', doneWhen: '完工标准', escalateWhen: '必须上报' },
    hints: {
      name: '角色名称，最多 12 字',
      objective: '一句话，动宾结构，写清它唯一要交出的东西，最多 120 字',
      upstream: '它的输入来自谁：成员 ID 或“主人”，逗号分隔，最多 6 个；没有就写“无”',
      downstream: '它的输出交给谁：成员 ID 或“主人”，逗号分隔，最多 6 个；没有就写“无”',
      inputs: '它只信任哪些上下文，每条最多 80 字，最多 6 条；没有就写“无”',
      doNot: '严禁做的事：哪些事属于别的角色，哪怕有能力也不能做；每条最多 80 字，1–8 条',
      workflow: '第一步，每步最多 100 字，共 1–6 步', next: '下一步',
      output: '固定的输出结构，例如固定小标题的 Markdown，或带 status / summary / issues 的 JSON 代码块；最多 600 字',
      write: '可以（只限派发时给的范围） 或 不可以', commands: '可以 或 不可以',
      doneWhen: '做到什么程度算完工，最多 200 字',
      escalateWhen: '遇到什么情况必须停下来上报（如信息缺失、前置条件不满足、连续两次修复失败），每条最多 80 字，1–6 条',
    },
    strict: '严格按以下格式输出，禁止输出任何开场白、客套话或总结性废话：',
    values: { none: '无', owner: '主人', scoped: '可以（只限派发时给的范围）', allow: '可以', deny: '不可以', join: '、', colon: '：', open: '（', close: '）' },
  },
  en: {
    intro: ['Write one role for my project in the format below. Output only this Markdown, nothing else.',
      'Keep the headings and the field names before each colon, replace each hint in square brackets, and stay within its limit.'],
    example: 'The role as it is now is already filled in below; rewrite it from there.',
    members: 'Team members (upstream and downstream may only name these; write the ID before the brackets): ',
    role: 'Role', titles: ['Mission & Position', 'Strict Boundaries', 'Workflow', 'Output Contract', 'Tool Permissions', 'Done & Escalation'],
    labels: {
      objective: 'Sole objective', upstream: 'Upstream', downstream: 'Downstream', inputs: 'Trusted inputs',
      write: 'Modify files', commands: 'Run commands', doneWhen: 'Done when', escalateWhen: 'Escalate when',
    },
    hints: {
      name: 'role name, at most 12 characters',
      objective: 'one sentence, verb first, naming the single thing it delivers; at most 120 characters',
      upstream: 'who its input comes from: member IDs or "owner", comma separated, at most 6; write "none" if nobody',
      downstream: 'who receives its output: member IDs or "owner", comma separated, at most 6; write "none" if nobody',
      inputs: 'the only context it trusts, at most 80 characters each, at most 6; write "none" if nothing',
      doNot: 'DO NOT …: work that belongs to other roles even if it could do it; at most 80 characters each, 1–8 items',
      workflow: 'first step, at most 100 characters each, 1–6 steps', next: 'next step',
      output: 'the fixed output structure, such as Markdown with fixed headings or a JSON code block with status / summary / issues; at most 600 characters',
      write: 'Allowed (only the files given at dispatch) or Not allowed', commands: 'Allowed or Not allowed',
      doneWhen: 'what finished means, at most 200 characters',
      escalateWhen: 'when it must stop and report (missing information, an unmet precondition, two failed fixes in a row); at most 80 characters each, 1–6 items',
    },
    strict: 'Output strictly in the following format, with no preamble, pleasantries or closing summary:',
    values: { none: 'none', owner: 'owner', scoped: 'Allowed (only the files given at dispatch)', allow: 'Allowed', deny: 'Not allowed', join: ', ', colon: ': ', open: ' (', close: ')' },
  },
};
const HINTS = new Set(Object.values(TEXT).flatMap(text => Object.values(text.hints)));

export function roleTemplateMarkdown(language: RoleTemplateLanguage, example?: { name?: string; definition?: Partial<RoleDefinition> }, members?: RoleTemplateMember[]) {
  const text = TEXT[language], { labels, hints, values } = text, role = example?.definition ?? {}, c = values.colon;
  const hint = (value: string) => `[${value}]`;
  const ids = (list?: string[]) => !list ? undefined : list.length ? list.map(id => id === 'owner' ? values.owner : id).join(values.join) : values.none;
  const nested = (label: string, list: string[] | undefined, fallback: string) => !list ? [`- ${label}${c}`, `  - ${hint(fallback)}`]
    : list.length ? [`- ${label}${c}`, ...list.map(item => `  - ${item}`)] : [`- ${label}${c}${values.none}`];
  const team = members?.length ? [{ id: 'owner', name: language === 'zh' ? '主人' : 'the owner' }, ...members] : [];
  const tools = role.tools;
  const lines = [
    ...text.intro, ...(example?.definition ? [text.example] : []),
    ...(team.length ? [text.members + team.map(member => member.id + values.open + member.name + values.close).join(values.join)] : []),
    '', `# ${text.role}${c}${example?.name || hint(hints.name)}`,
    '', `## 1. ${text.titles[0]}`,
    `- ${labels.objective}${c}${role.objective || hint(hints.objective)}`,
    `- ${labels.upstream}${c}${ids(role.upstream) ?? hint(hints.upstream)}`,
    `- ${labels.downstream}${c}${ids(role.downstream) ?? hint(hints.downstream)}`,
    ...nested(labels.inputs, role.inputs, hints.inputs),
    '', `## 2. ${text.titles[1]}`, ...(role.doNot?.length ? role.doNot : [hint(hints.doNot)]).map(item => `- ${item}`),
    '', `## 3. ${text.titles[2]}`, ...(role.workflow?.length ? role.workflow : [hint(hints.workflow), hint(hints.next)]).map((item, index) => `${index + 1}. ${item}`),
    '', `## 4. ${text.titles[3]}`, text.strict, role.output || hint(hints.output),
    '', `## 5. ${text.titles[4]}`,
    `- ${labels.write}${c}${tools ? (tools.write === 'scoped' ? values.scoped : values.deny) : hint(hints.write)}`,
    `- ${labels.commands}${c}${tools ? (tools.commands ? values.allow : values.deny) : hint(hints.commands)}`,
    '', `## 6. ${text.titles[5]}`, `- ${labels.doneWhen}${c}${role.doneWhen || hint(hints.doneWhen)}`,
    ...nested(labels.escalateWhen, role.escalateWhen?.length ? role.escalateWhen : undefined, hints.escalateWhen),
  ];
  return lines.join('\n') + '\n';
}

type SectionKey = 'mission' | 'boundaries' | 'workflow' | 'output' | 'tools' | 'exit';
// Checked in this order: an exit title such as "Escalation process" must not read as the workflow.
const SECTIONS: [SectionKey, RegExp][] = [
  ['boundaries', /boundar|red ?lines?|\bdo not\b|严禁|红线|边界|禁止|禁区/i],
  ['tools', /tool|permission|权限|工具/i],
  ['exit', /\bdone\b|finish|complet|\bexit\b|escalat|terminat|\bstop|完工|完成|上报|终止|异常/i],
  ['workflow', /workflow|\bsteps?\b|procedure|process|流程|步骤/i],
  ['output', /output|contract|输出|契约/i],
  ['mission', /mission|position|identity|objective|使命|协作位置|身份|目标|定位/i],
];
const LABELS = {
  objective: /^(?:唯一目标|核心目标|目标|核心产出|核心使命|(?:sole |single |one |core )?(?:objective|goal|mission))$/i,
  upstream: /^(?:上游输入|上游|输入来自|upstream(?: input)?|input from|receives from)$/i,
  downstream: /^(?:下游交接|下游|输出交给|downstream(?: handoff)?|hands? off to|output to|handoff)$/i,
  inputs: /^(?:只信任的输入|只信任|信任的输入|可信输入|输入|trusted (?:inputs?|context)|trusts?|inputs?)$/i,
  doneWhen: /^(?:完工标准|完工条件|完成标准|完工|(?:done|finished|complete) when|done|definition of done|completion)$/i,
  escalateWhen: /^(?:必须上报|必须停下上报|停下上报|上报条件|上报|escalate(?: when)?|escalation|(?:stop and report|must stop|stop) when)$/i,
  name: /^(?:角色名称|角色名|名称|角色|role(?: name)?|name)$/i,
};
const WRITE = /修改文件|改文件|写文件|编辑文件|(?:modify|edit|write|change) files|file (?:changes|edits|writes)|^write$/i;
const COMMANDS = /命令|终端|commands?|terminal|shell/i;
const DENY = /不可以|不能|不允许|禁止|不行|^否|^无|没有|只读|\bno\b|\bnot\b|cannot|can't|\bfalse\b|\bnone\b|read[- ]only|\bden(?:y|ied)|forbidden|disallow|❌|✗/i;
const ALLOW = /可以|允许|^是|^有|\byes\b|\btrue\b|allow|\bscoped\b|\bcan\b|✅|✓/i;
const NONE = /^(?:无|没有|暂无|none|nobody|nothing|n\/a|-|—)$/i;
const OWNER = /^(?:the\s+)?(?:owner|user|主人|用户|我)$/i;
const MARKER = /^\s*(?:[-*+•·▪●○◦–]\s+|\d{1,3}\s*[.)、．:：]\s*|[（(]\d{1,3}[)）]\s*|[①-⑳]\s*|第\s*[一二三四五六七八九十\d]{1,3}\s*步\s*[:：、.．]?\s*|step\s*\d{1,3}\s*[:：.)、-]?\s*)(?:\[[ xX]\]\s*)?/i;
const FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​‎‏‪-‮⁠⁦-⁩﻿]/g;

const unbracket = (value: string) => {
  const inner = /^\[([^[\]]*)\]$/.exec(value)?.[1];
  return inner === undefined ? value : HINTS.has(inner.trim()) ? '' : inner.trim();
};
const plain = (line: string) => unbracket(line.replace(MARKER, '').replace(/\*\*/g, '').trim());
const isItem = (line: string) => MARKER.test(line) && line.replace(MARKER, '').trim() !== '';

function headingTitle(line: string) {
  if (line.length > 300) return;
  const title = /^\s{0,3}#{1,6}\s*(.*?)[\s#]*$/.exec(line)?.[1] ?? /^\s{0,3}(?:\*\*|__)(.+)(?:\*\*|__)\s*[:：]?\s*$/.exec(line)?.[1];
  return title?.replace(/\*\*|__/g, '').trim() || undefined;
}
const roleName = (title: string) => /^(?:role|角色)(?:\s*name|名称)?\s*[:：]\s*(.*)$/i.exec(title)?.[1];
const sectionOf = (title: string) => SECTIONS.find(([, pattern]) => pattern.test(title))?.[0];

// A reply wrapped whole in a code fence loses that wrapper and the chatter after it; a fence inside (a JSON output contract) stays.
function unwrap(lines: string[]) {
  const first = lines.findIndex(line => { const title = headingTitle(line); return !!title && (roleName(title) !== undefined || !!sectionOf(title)); });
  if (first < 0) return lines;
  let opener = first - 1;
  while (opener >= 0 && !FENCE.test(lines[opener])) opener--;
  if (opener < 0 || lines.slice(0, opener).filter(line => FENCE.test(line)).length % 2) return lines;
  const rest = lines.slice(opener + 1);
  const fences = rest.map((line, index) => FENCE.test(line) ? index : -1).filter(index => index >= 0);
  return fences.length % 2 ? rest.slice(0, fences[fences.length - 1]) : rest;
}

function splitSections(text: string) {
  const sections: Partial<Record<SectionKey, string[]>> = {};
  let current: string[] = [], fence: string | undefined, name: string | undefined;
  for (const line of unwrap(text.split('\n'))) {
    const mark = FENCE.exec(line);
    if (mark && (!fence || (mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()))) fence = fence ? undefined : mark[1];
    const title = !fence && !mark ? headingTitle(line) : undefined;
    const named = title === undefined ? undefined : roleName(title);
    if (named !== undefined) { name ??= named; continue; }
    const key = title && sectionOf(title);
    if (key && !sections[key]) { current = sections[key] = []; continue; }
    current.push(line);
    const label = !name && !Object.keys(sections).length ? labelOf(line) : undefined;
    if (label && LABELS.name.test(label.head)) name = label.value;
  }
  return { sections, name };
}

function labelOf(line: string) {
  const colon = line.search(/[:：]/);
  if (colon < 1 || colon > 60) return;
  const head = line.slice(0, colon).replace(MARKER, '').replace(/\*\*|__|`/g, '').replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, ' ').trim();
  return { head, value: line.slice(colon + 1).replace(/^\s*(?:\*\*|__)\s*/, '').trim() };
}

// Lines under each label until the next one; the label's own line contributes the text after its colon.
function labeled<K extends string>(lines: string[], labels: Record<K, RegExp>) {
  const buckets: Partial<Record<K, string[]>> = {}, loose: string[] = [];
  let current: string[] = loose;
  for (const line of lines) {
    const label = labelOf(line);
    const key = label && (Object.keys(labels) as K[]).find(name => labels[name].test(label.head));
    if (key && label && !buckets[key]) current = buckets[key] = [label.value];
    else current.push(line);
  }
  return { buckets, loose };
}

// One item per marked line, or per unmarked line when it is not indented; indented lines continue the item above.
// Prose after a blank line below marked items is the AI talking again ("Hope this helps"), not another item.
function items(lines: string[], marked = false) {
  const list: string[] = [];
  let blank = false;
  for (const line of lines) {
    if (!line.trim()) { blank = true; continue; }
    const item = isItem(line), indented = /^\s{2,}/.test(line);
    if (!item && marked && blank && !indented) break;
    blank = false;
    marked ||= item;
    if (!item && list.length && indented) { list[list.length - 1] += ' ' + plain(line); continue; }
    if (!item && /[:：]\s*$/.test(line)) continue;
    list.push(plain(line));
  }
  return list.filter(Boolean);
}
// A text field is its first paragraph: anything after a blank line is the AI talking again.
const textOf = (lines?: string[]) => lines && unbracket(lines.join('\n').trim().split(/\n\s*\n/)[0].split('\n').map(plain).filter(Boolean).join(' '));
function listOf(lines?: string[]) {
  if (!lines) return;
  const [first, ...rest] = lines;
  const all = [...(first ? first.split(/[;；]/).map(part => part.trim()) : []), ...items(rest, !!first)].map(unbracket).filter(Boolean);
  if (!all.length) return;
  return all.length === 1 && NONE.test(all[0]) ? [] : all;
}
function membersOf(lines?: string[]) {
  const text = textOf(lines);
  if (text === undefined || !text) return;
  if (NONE.test(text)) return [];
  const tokens = text.split(/[,，、;；/]|\s+(?:and|和|与)\s+/).map(token => token.replace(/[（(][^）)]*[）)]|[`'"“”]/g, '').trim())
    .map(token => OWNER.test(token) ? 'owner' : token).filter(token => /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,31}$/u.test(token));
  return tokens.length ? [...new Set(tokens)] : undefined;
}
function toolsOf(lines?: string[]) {
  const found: { write?: 'none' | 'scoped'; commands?: boolean } = {};
  for (const line of lines ?? []) {
    const box = /^\s*(?:[-*+]\s*)?\[([ xX])\]\s*(.+)$/.exec(line);
    const label = box ? { head: box[2], value: '' } : labelOf(line);
    if (!label) continue;
    const value = unbracket(label.value);
    const allowed = box ? box[1] !== ' ' : !value ? undefined : DENY.test(value) ? false : ALLOW.test(value) ? true : undefined;
    if (allowed === undefined) continue;
    if (WRITE.test(label.head)) found.write ??= allowed ? 'scoped' : 'none';
    else if (COMMANDS.test(label.head)) found.commands ??= allowed;
  }
  return found.write && found.commands !== undefined ? { write: found.write, commands: found.commands } : undefined;
}
// The fixed "no preamble" sentence is added back by every renderer, so it is not part of the stored format.
function outputOf(lines?: string[]) {
  const kept = (lines ?? []).filter(line => !/开场白|客套话|preamble|pleasantr/i.test(line));
  while (kept.length && !kept[0].trim()) kept.shift();
  const text = kept.join('\n').trimEnd();
  return unbracket(text) ? text : undefined;
}

function readDefinition(sections: Partial<Record<SectionKey, string[]>>) {
  const mission = labeled(sections.mission ?? [], { objective: LABELS.objective, upstream: LABELS.upstream, downstream: LABELS.downstream, inputs: LABELS.inputs });
  const exit = labeled(sections.exit ?? [], { doneWhen: LABELS.doneWhen, escalateWhen: LABELS.escalateWhen });
  const fallback = sections.mission && !mission.buckets.objective ? items(mission.loose).slice(0, 1) : undefined;
  const required = (list?: string[]) => list?.length ? list : undefined;
  return {
    objective: textOf(mission.buckets.objective ?? fallback),
    upstream: membersOf(mission.buckets.upstream),
    downstream: membersOf(mission.buckets.downstream),
    inputs: listOf(mission.buckets.inputs),
    doNot: required(sections.boundaries && items(sections.boundaries)),
    workflow: required(sections.workflow && items(sections.workflow)),
    output: outputOf(sections.output),
    tools: toolsOf(sections.tools),
    doneWhen: textOf(exit.buckets.doneWhen) || undefined,
    escalateWhen: required(listOf(exit.buckets.escalateWhen)),
  };
}

export function parseRoleMarkdown(text: string): ParsedRole {
  const source = (typeof text === 'string' ? text : '').slice(0, MAX_INPUT).normalize('NFC').replace(/\r\n?/g, '\n').replace(INVISIBLE, '');
  const { sections, name: rawName } = splitSections(source);
  const read = readDefinition(sections), clipped = new Set<RoleField | 'name'>();
  const clip = (key: RoleField | 'name', value: string, max: number) => {
    const chars = [...value];
    if (chars.length <= max) return value;
    clipped.add(key);
    return chars.slice(0, max).join('').trimEnd();
  };
  const definition: Partial<RoleDefinition> = {};
  for (const key of ['objective', 'output', 'doneWhen'] as const) if (read[key]) definition[key] = clip(key, read[key], ROLE_TEMPLATE_LIMITS[key]);
  for (const key of Object.keys(LIST_LIMITS) as (keyof typeof LIST_LIMITS)[]) {
    const list = read[key], [count, length] = LIST_LIMITS[key];
    if (!list) continue;
    if (list.length > count) clipped.add(key);
    definition[key] = list.slice(0, count).map(item => clip(key, item, length));
  }
  if (read.tools) definition.tools = read.tools;
  const name = rawName === undefined ? '' : clip('name', unbracket(rawName.replace(/\*\*|`/g, '').trim()), ROLE_TEMPLATE_LIMITS.name);
  return {
    definition, ...(name ? { name } : {}),
    missing: FIELDS.filter(key => definition[key] === undefined),
    clipped: (['name', ...FIELDS] as const).filter(key => clipped.has(key)),
  };
}
