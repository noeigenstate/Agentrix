import type { RoleDefinition, RoleTools } from '../../shared/types';

// The five-module role definition as the role editor reads, checks and previews it. Field names and limits follow
// .test-output/plans/role-definition-contract.md; main validates the saved file again and its refusal is shown as is.
type Words = (text: string, values?: Record<string, string | number>) => string;
export type TextKey = 'objective' | 'output' | 'doneWhen';
export type ListKey = 'doNot' | 'inputs' | 'workflow' | 'escalateWhen';
export type PeerKey = 'upstream' | 'downstream';
export type DefinitionField = TextKey | ListKey | PeerKey;
export type DefinitionIssue =
  | { code: 'empty' | 'control' } | { code: 'long'; max: number; count: number }
  | { code: 'few' | 'many'; min: number; max: number; count: number } | { code: 'item-long'; index: number; max: number; count: number };

export const OWNER = 'owner';
export const TEXT_LIMITS: Record<TextKey, number> = { objective: 120, output: 600, doneWhen: 200 };
export const LIST_LIMITS: Record<ListKey, { min: number; max: number; each: number }> = {
  doNot: { min: 1, max: 8, each: 80 }, inputs: { min: 0, max: 6, each: 80 },
  workflow: { min: 1, max: 6, each: 100 }, escalateWhen: { min: 1, max: 6, each: 80 },
};
export const PEER_LIMIT = 6;

export const charCount = (text: string) => [...text.normalize('NFC').trim()].length;
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/;
const oneLine = (text: string) => text.normalize('NFC').replace(/\s*\n\s*/g, ' ').trim();
const items = (list: string[]) => list.map(oneLine).filter(Boolean);

// What a save writes: trimmed text, single-line items with blank lines dropped.
export function normalizeDefinition(definition: RoleDefinition): RoleDefinition {
  const { doNot, inputs, workflow, escalateWhen } = definition;
  return {
    ...definition, objective: oneLine(definition.objective), doneWhen: oneLine(definition.doneWhen),
    output: definition.output.normalize('NFC').trim(),
    doNot: items(doNot), inputs: items(inputs), workflow: items(workflow), escalateWhen: items(escalateWhen),
  };
}

function textIssue(key: TextKey, text: string): DefinitionIssue | undefined {
  const count = charCount(text);
  if (!count) return { code: 'empty' };
  if (count > TEXT_LIMITS[key]) return { code: 'long', max: TEXT_LIMITS[key], count };
  if (CONTROL.test(text)) return { code: 'control' };
}

function listIssue(key: ListKey, list: string[]): DefinitionIssue | undefined {
  const { min, max, each } = LIST_LIMITS[key], kept = items(list);
  if (kept.length < min || kept.length > max) return { code: kept.length < min ? 'few' : 'many', min, max, count: kept.length };
  const index = kept.findIndex(item => charCount(item) > each);
  if (index >= 0) return { code: 'item-long', index: index + 1, max: each, count: charCount(kept[index]) };
  if (kept.some(item => CONTROL.test(item))) return { code: 'control' };
}

export function definitionIssues(definition: RoleDefinition): Partial<Record<DefinitionField, DefinitionIssue>> {
  const issues: Partial<Record<DefinitionField, DefinitionIssue>> = {};
  for (const key of Object.keys(TEXT_LIMITS) as TextKey[]) issues[key] = textIssue(key, definition[key]);
  for (const key of Object.keys(LIST_LIMITS) as ListKey[]) issues[key] = listIssue(key, definition[key]);
  for (const key of ['upstream', 'downstream'] as const) {
    const count = definition[key].length;
    if (count > PEER_LIMIT) issues[key] = { code: 'many', min: 0, max: PEER_LIMIT, count };
  }
  return Object.fromEntries(Object.entries(issues).filter(([, issue]) => issue));
}

export const toolWords = (tools: RoleTools, t: Words) => ({
  write: t(tools.write === 'scoped' ? '只能修改派发时给定范围内的文件。' : '以只读方式运行，任何情况下都不修改文件。'),
  commands: t(tools.commands ? '可以执行终端命令。' : '不能执行终端命令。'),
});

// The self-description a role reads at the top of its task card, laid out as main writes it (roleDefinitionText in
// electron/features/agents/role-definition.cjs) but in the owner's language and with member names: the owner's template
// sections in order, then tools and exit.
export function selfBrief(name: string, raw: RoleDefinition, nameOf: (id: string) => string, t: Words): string {
  const definition = normalizeDefinition(raw), tools = toolWords(definition.tools, t);
  const peers = (ids: string[]) => ids.map(nameOf).join(t('、')) || '—';
  const list = (items: string[], indent = '') => items.map(item => `${indent}- ${item}`).join('\n');
  const trusted = definition.inputs.length ? [`${t('- 只信任的输入：')}\n${list(definition.inputs, '  ')}`] : [];
  return [
    t('# 角色：{name}', { name: name.trim() }),
    [t('## 1. 核心使命与协作位置'), t('- 唯一目标：{objective}', { objective: definition.objective }),
      t('- 上游输入：{upstream}', { upstream: peers(definition.upstream) }), t('- 下游交接：{downstream}', { downstream: peers(definition.downstream) }),
      ...trusted].join('\n'),
    `${t('## 2. 职责红线（严禁越界）')}\n${list(definition.doNot)}`,
    `${t('## 3. 标准执行步骤')}\n${definition.workflow.map((step, index) => `${index + 1}. ${step}`).join('\n')}`,
    `${t('## 4. 输出契约')}\n${t('严格按以下格式输出，禁止输出任何开场白、客套话或总结性废话：')}\n\n${definition.output}`,
    `${t('## 工具权限')}\n${tools.write}\n${tools.commands}`,
    `${t('## 完工与上报')}\n${definition.doneWhen}\n\n${t('遇到以下情况必须停下来上报：')}\n${list(definition.escalateWhen)}`,
  ].join('\n\n');
}
