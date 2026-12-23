// The lines the conversation gets from events that belong to no item: the context was compacted, a result was too large to keep, the host has a global
// Codex rules file, and a Claude session runs on the sign-in in place of the saved key. native-model.ts makes them items (kind context-compacted /
// item-dropped / host-rules / sign-in-route / conversation-missing, id notice:<sequence>); each is an entry marked `notice`, which the feed draws as a
// quiet line of its own with no speaker, so it is seen without opening anything. They are no reply of the agent: the round's result is read
// without them (`isNotice`). A number no event carried is not written.
import type { ConversationEntry } from '../../shared/types';
import { currentLanguage, t } from '../../shared/i18n';
import type { NativeItem, NativeModel } from './native-model.ts';

const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
// From ten thousand on, in the unit the language counts by (one decimal, ".0" dropped): 18 万 and 2.1 万, or 180k and 21k; the plain number below it.
export function tokenWords(count: number) {
  if (count < 10000) return String(count);
  return currentLanguage() === 'en' ? `${Number((count / 1000).toFixed(1))}k` : `${Number((count / 10000).toFixed(1))} 万`;
}
// Megabytes (1024 × 1024 bytes) with one decimal.
export const sizeWords = (bytes: number) => (bytes / 1048576).toFixed(1);

function compactedLine({ content }: NativeItem) {
  const before = number(content.preTokens), after = number(content.postTokens);
  const what = content.trigger === 'manual' ? t('上下文已压缩（手动）') : t('上下文已压缩（自动）');
  // A Chinese bracket needs no space before the dot; an English one does.
  const line = before !== null && after !== null ? `${what}${currentLanguage() === 'en' ? ' ' : ''}· ${t('{from} → {to} token', { from: tokenWords(before), to: tokenWords(after) })}` : what;
  return `${line} · ${t('较早的对话已整理成摘要，可以接着聊')}`;
}

function droppedLine({ content }: NativeItem) {
  const bytes = number(content.bytes);
  return bytes === null ? t('有一条结果太大，未显示，任务继续') : t('有一条结果太大（{size} MB），未显示，任务继续', { size: sizeWords(bytes) });
}

// No setting keeps a global rules file out of a Codex session, so the session started with it and the owner is told where it is.
const hostRulesLine = ({ content }: NativeItem) => t('本机 Codex 有全局规则文件 {path}，它会作用于每个项目，Agentrix 无法为本会话关闭它。', { path: String(content.path ?? '') });

// The saved API key cannot be used now, so the session is billed to the plan Claude Code is signed in to; the reason says what to fix to return to the key.
const SIGN_IN_ROUTE: Record<string, string> = {
  invalid_key: '保存的 API 密钥无效，本会话改用 Claude Code 自己的登录（Pro/Max 套餐）运行。',
  key_forbidden: '保存的 API 密钥没有调用权限，本会话改用 Claude Code 自己的登录（Pro/Max 套餐）运行。',
  credits_exhausted: 'API 控制台的余额已用完，本会话改用 Claude Code 自己的登录（Pro/Max 套餐）运行。',
  account_limit: 'API 的花费上限已到，本会话改用 Claude Code 自己的登录（Pro/Max 套餐）运行。',
};
const signInRouteLine = ({ content }: NativeItem) => t(SIGN_IN_ROUTE[String(content.reason)] ?? 'API 密钥当前不可用，本会话改用 Claude Code 自己的登录（Pro/Max 套餐）运行。');

// The pane's saved conversation is gone where its CLI keeps them (deleted, or another account's), so the session began a new one.
const MISSING = '保存的对话已找不到（可能已被删除，或属于另一个账号），已开始新的对话。';

// The words an item of these kinds is drawn as; null for any other item.
export function noticeText(item: NativeItem) {
  return item.kind === 'context-compacted' ? compactedLine(item) : item.kind === 'item-dropped' ? droppedLine(item)
    : item.kind === 'host-rules' ? hostRulesLine(item) : item.kind === 'sign-in-route' ? signInRouteLine(item)
    : item.kind === 'conversation-missing' ? t(MISSING) : null;
}

export const isNotice = (entry: Pick<ConversationEntry, 'id'>) => entry.id.startsWith('notice:');

// Main tells of a CLI's global rules file each time one of its sessions starts; the owner is told once: again only when its path changed or a session
// of that CLI opened without one since. The window remembers it by CLI (the view stores nothing), and each notice and opening is decided once, so a
// redraw, a new snapshot or the view drawn again never takes back a line it showed.
const toldRules = new Map<string, string>(), shownRules = new Map<string, boolean>(), openings = new Set<string>();

// Whether an entry of this session's conversation is shown: every one but a rules notice the owner was told already.
export function toldOnce(model: NativeModel) {
  const session = model.identity?.runtimeSessionId ?? '', cli = model.identity?.provider ?? '';
  if (model.opening === 'none' && !openings.has(session)) { openings.add(session); toldRules.delete(cli); }
  return (entry: ConversationEntry) => {
    const item = isNotice(entry) ? model.items[entry.id] : undefined, key = `${session}/${entry.id}`;
    if (item?.kind !== 'host-rules') return true;
    if (!shownRules.has(key)) {
      const path = String(item.content.path ?? '');
      shownRules.set(key, path !== toldRules.get(cli));
      toldRules.set(cli, path);
    }
    return shownRules.get(key)!;
  };
}
