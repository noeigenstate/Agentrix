// The lead's memory as a conversation tells it: one quiet line per note kept or taken back, never a document card.
// Two sources say a note was kept. The retired project memory tools (memory_remember / memory_recall, read only from older conversations) name the
// note by its key in their arguments and result; a CLI's own memory folder (Claude Code's <home>/.claude/projects/<project>/memory) holds one Markdown file
// per note, its name and description in the file's front matter. The folder is told by where the file is, never by its name.
// The words come through the caller's t (src/shared/i18n.ts), so this module loads without the locale file.
import type { AgentActionBrief } from './types';
import { memoryCallOf } from '../../electron/features/run-steps/run-steps.mjs';
export { memoryCallOf, memoryNoteOf } from '../../electron/features/run-steps/run-steps.mjs';

// remember: the key, its one-line summary, the whole note and the owner's words it keeps (quote); updated: the key already held a note.
// recall: the key taken back. A field the call did not give is absent.
export type MemoryNote = { call: 'remember'; key?: string; summary?: string; text?: string; quote?: string; updated: boolean } | { call: 'recall'; key?: string };
type Translate = (text: string, values?: Record<string, string | number>) => string;

const word = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

// Old steps may name only the tool.
export function memoryOf(tool: AgentActionBrief): MemoryNote | null {
  if (tool.memory) return tool.memory;
  const call = tool.kind === 'mcp' ? memoryCallOf(tool.tool) : null;
  return call === 'remember' ? { call, updated: false } : call ? { call } : null;
}

// A Markdown file in a CLI's own memory folder: Claude Code keeps each project's notes in <config>/projects/<project>/memory.
const CLI_MEMORY = /(?:^|[\\/])\.claude[\\/]projects[\\/][^\\/]+[\\/]memory[\\/](?:[^\\/]+[\\/])*[^\\/]+\.md$/i;
export const cliMemoryFile = (file: string) => CLI_MEMORY.test(file);

// The name and description a memory file's front matter gives, each absent when it gives none.
export function memoryFront(text: string): { name?: string; description?: string } {
  const head = /^\s*---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? '';
  const field = (key: string) => word(new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(head)?.[1]?.replace(/^(["'])(.*)\1$/, '$2'));
  const name = field('name'), description = field('description');
  return { ...(name && { name }), ...(description && { description }) };
}

// The one line a note is drawn as: 已记住 / 已更新记忆 with its key and summary, or 取回记忆 with its key. A note whose key no source named says only what was done.
export function memoryLine(note: MemoryNote, t: Translate) {
  if (note.call === 'recall') return note.key ? t('取回记忆：{key}', { key: note.key }) : t('取回记忆');
  const said = note.key && note.summary ? `${note.key} — ${note.summary}` : note.key ?? note.summary;
  if (!said) return note.updated ? t('已更新记忆') : t('已记住');
  return note.updated ? t('已更新记忆：{note}', { note: said }) : t('已记住：{note}', { note: said });
}
