import type { RoleAccess, RoleDefinition } from '../../shared/types';
import { normalizeRoleDefinition, ROLE_ACCESS, ROLE_CARD_MAX_BYTES, roleCardBytes } from '../../../electron/features/routing/role-definition.mjs';

// A role's definition as the editor reads and checks it: one free description and one of three access tiers. The limits and
// the text check are main's own (role-definition.mjs); main validates the saved file again and its refusal is shown as is.
type Words = (text: string, values?: Record<string, string | number>) => string;
export type DescriptionIssue = { code: 'empty' | 'control' } | { code: 'too-large'; bytes: number; limit: number };

export { ROLE_CARD_MAX_BYTES, roleCardBytes };
export const charCount = (text: string) => [...text.normalize('NFC').trim()].length;

// The three tiers in main's order, each with its short name and what it lets the role do.
const TIER_WORDS: Record<RoleAccess, { label: string; detail: string }> = {
  read: { label: '只看不改', detail: '可以读文件、运行检查命令（测试、构建、看改动），不能改项目里的文件。' },
  scoped: { label: '可改指定范围', detail: '要改哪些文件由总指挥每次派活时指定，范围外的文件一律不能改。' },
  all: { label: '可改全部', detail: '可以改项目里的任何文件。和其他档一样，不能提交、不能推送。' },
};
export const ACCESS_TIERS = ROLE_ACCESS.map(id => ({ id, ...TIER_WORDS[id] }));
export const accessLabel = (access: RoleAccess, t: Words) => t((TIER_WORDS[access] ?? TIER_WORDS.read).label);

// The rules Agentrix adds after every role's description; the editor shows them read-only.
export const SHARED_RULES = [
  '汇报先说结论，用大白话、简短；要主人决定的事单独一段写清选项和建议；文件、命令等技术细节放进交回记录，不写进正文。',
  '只改这次派活允许的文件（按所选权限）；范围外的改动会被退回。',
  '不提交、不推送，不做改写 git 历史的操作。',
  '不再派别的角色，不直接问主人；做不了就停下，说清缺什么。',
  '只跑这次改动相关的检查，不跑全套，已经通过的不重跑。',
  '以派活单和随附的材料为准，不盲信别人的自述结论。',
  '做完的标准：说明里写的事已完成并做过简单检查，把结果交回总指挥。遇到信息缺失、前提不满足、需要改范围外的文件、同一问题连续两次修不好，先停下来上报。',
  '写代码时遵守项目的代码规范。',
];

// What a save writes, as main stores it: line breaks made plain, trimmed, the line breaks inside kept.
export const normalizeDefinition = (definition: RoleDefinition): RoleDefinition => normalizeRoleDefinition(definition).definition ?? definition;

export function descriptionIssue(text: string, name = '', access: RoleAccess = ROLE_ACCESS[0]): DescriptionIssue | undefined {
  if (!charCount(text)) return { code: 'empty' };
  const checked = normalizeRoleDefinition({ description: text, access }, { name });
  if (!checked.error) return;
  return checked.error.code === 'role-card-too-large'
    ? { code: 'too-large', bytes: checked.error.bytes, limit: checked.error.limit }
    : { code: 'control' };
}
