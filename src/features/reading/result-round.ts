import type { ConversationEntry, GitChange } from '../../shared/types';

// The steps that check work, by the phrase the activity text gives a command: what was run, and whether it passed.
// Anything else the agent says about its checks is its own word, shown as such.
export const CHECKS = new Set(['运行测试', '检查类型', '构建项目', '检查代码格式']);

type Round = { goal: string; reply: string; written: string[] };
function lastWhere<T>(items: readonly T[], test: (item: T) => unknown): T | undefined {
  for (let index = items.length - 1; index >= 0; index--) if (test(items[index])) return items[index];
}
// The last thing you asked: an answer you gave the agent's question, a message still queued and one main sent the agent on its own (`internal`: a wake-up
// or self-check) do not start a round.
const asked = (entry: ConversationEntry) => entry.role === 'user' && !entry.answer && !entry.queued && (entry as { internal?: boolean }).internal !== true;
function startOf(entries: readonly ConversationEntry[]) {
  for (let index = entries.length - 1; index >= 0; index--) if (asked(entries[index])) return index;
  return -1;
}
// A step whose end its source could not confirm (a native session's "unknown": a lost frame, a "!" command of uncertain result) is neither done nor failed.
// The flag is set only by that source; a failed step is a failure whatever else it says.
export const unconfirmed = (tool?: ConversationEntry['tool']) => !!tool && !tool.failed && (tool as { unconfirmed?: boolean }).unconfirmed === true;
export const writtenBy = (round: readonly ConversationEntry[]) => [...new Set(round.flatMap(entry => entry.tool?.done && !entry.tool.failed && !unconfirmed(entry.tool) ? entry.tool.written ?? [] : []))];
const replyOf = (round: readonly ConversationEntry[]) => lastWhere(round, entry => entry.role === 'assistant' && entry.text);

// What the round did, from the agent's own conversation: the last thing you asked, the answer it ended on, and the
// files its steps wrote.
export function lastRound(entries: readonly ConversationEntry[]): Round {
  const start = startOf(entries), round = entries.slice(start + 1);
  return { goal: start >= 0 ? entries[start].text ?? '' : '', reply: replyOf(round)?.text ?? '', written: writtenBy(round) };
}

const STATE: Record<string, string> = { M: '修改', A: '新增', D: '删除', R: '重命名', C: '复制', U: '冲突', '?': '新文件' };
// A changed file's state in Git, the way the review card names it.
export const changeLabel = (change: Pick<GitChange, 'untracked' | 'index' | 'worktree'>) =>
  change.untracked ? STATE['?'] : STATE[(change.worktree.trim() || change.index.trim())[0]] ?? change.worktree;

export type ResultKind = 'picture' | 'code' | 'text' | 'failed';
export type RoundCheck = { id: string; phrase: string; target: string; done: boolean; failed: boolean; unconfirmed?: boolean };
// What the source of a round said about how it ended, in the words the row shows (a native session's turn.completed; a terminal session has none):
// how long the round took in milliseconds, the spend and the tokens as text, and the sentence for a round that did not complete. A fact the source did
// not give is absent, never zero.
export type ResultFacts = { durationMs?: number | null; spend?: string; tokens?: string; message?: string };
// A message the round answers, as its record has it: the owner's, Agentrix's notice or a planner's (sender), with its pictures. inserted: sent while the round ran.
export type RoundAsk = { id: string; text: string; images?: string[]; imagesOmitted?: boolean; at: number; sender?: ConversationEntry['sender']; inserted: boolean };
// The messages since the last answer in words, oldest first: a message sent while the agent still worked joins the round it went into. Without a turn end in
// the records, an answer in words is taken as the end of the round before, so an earlier round's message is never quoted as this one's.
function asksOf(entries: readonly ConversationEntry[], start: number): RoundAsk[] {
  const found = [start];
  for (let index = start - 1; index >= 0 && !(entries[index].role === 'assistant' && entries[index].text); index--) if (asked(entries[index])) found.unshift(index);
  return found.map((index, order) => {
    const { id, text = '', images, at, sender } = entries[index], omitted = (entries[index] as { imagesOmitted?: boolean }).imagesOmitted;
    return { id, text, ...(images ? { images } : {}), ...(omitted ? { imagesOmitted: true } : {}), at, ...(sender ? { sender } : {}), inserted: order > 0 };
  });
}
export type LatestResult = {
  kind: ResultKind;
  // The entry the status row stands over and the actions under: the picture, the last reply, or the step the round ended on.
  anchor: string;
  request: string; startedAt: number; endedAt: number;
  asks: RoundAsk[];
  reply: string; written: string[]; checks: RoundCheck[];
  picture: { path: string; prompt: string } | null;
  // What stopped a failed round: the step's target.
  failure: string;
  // The step a failed round ended on, with the first line it printed: the conversation shows no step, so the result says it.
  failedStep?: { target: string; reason: string };
  facts?: ResultFacts;
};

// The first line a step printed, cut to one short sentence: why it failed.
export const failureReason = (output: string) => { const line = output.split(/\r?\n/).find(row => row.trim())?.trim() || ''; return line.length > 140 ? `${line.slice(0, 139)}…` : line; };

// The latest round, once it has ended: its kind and what it left. Null while the agent works or waits (nothing to hand
// in yet), and for a round that left neither a reply, a picture nor files. Only this round carries the result card.
// failure: how the round failed when the source says so (a native session's turn.completed), when no step of it did.
// facts: what that source said about the end; stopped: the source says the round was stopped, which it is even when its last step failed.
export function latestResult(entries: readonly ConversationEntry[], { idle, interrupted, failure: reported = '', facts, stopped = false }: { idle: boolean; interrupted: boolean; failure?: string; facts?: ResultFacts; stopped?: boolean }): LatestResult | null {
  const start = startOf(entries);
  if (!idle || start < 0) return null;
  const round = entries.slice(start + 1), last = round.at(-1);
  if (!last) return null;
  const tools = round.filter(entry => entry.tool);
  const reply = replyOf(round);
  const base = {
    request: entries[start].text ?? '', startedAt: entries[start].at, endedAt: last.at, asks: asksOf(entries, start), reply: reply?.text ?? '', written: writtenBy(round),
    checks: tools.filter(entry => entry.tool!.kind === 'command' && entry.tool!.phrase && CHECKS.has(entry.tool!.phrase))
      .map(({ id, tool }) => ({ id, phrase: tool!.phrase!, target: tool!.target, done: tool!.done, failed: tool!.failed, ...(unconfirmed(tool) ? { unconfirmed: true } : {}) })),
    ...(facts ? { facts } : {}),
  };
  const failedStep = !stopped && last.tool?.failed ? { target: last.tool.target, reason: failureReason(last.tool.output || '') } : null;
  const failure = failedStep?.target ?? (stopped ? '' : reported);
  if (interrupted || failure) return { ...base, kind: 'failed', anchor: last.id, picture: null, failure, ...(failedStep ? { failedStep } : {}) };
  const drawn = lastWhere(round, entry => entry.generated && entry.images?.[0]);
  if (drawn) return { ...base, kind: 'picture', anchor: drawn.id, picture: drawn.generated!, failure: '' };
  if (base.written.length) return { ...base, kind: 'code', anchor: last.id, picture: null, failure: '' };
  return reply ? { ...base, kind: 'text', anchor: reply.id, picture: null, failure: '' } : null;
}

export type ResultAction = 'enlarge' | 'save' | 'open' | 'continue' | 'ask' | 'copy' | 'retry';
// The buttons under a result, in order, and which of them can act now. A picture an SSH agent drew is saved after it is
// read back over the connection; a retry sends the request again, so only while the agent sits at its input.
export function resultActions(result: LatestResult, { canSend }: { canSend: boolean }): { id: ResultAction; disabled: boolean }[] {
  const action = (id: ResultAction, disabled = false) => ({ id, disabled });
  switch (result.kind) {
    case 'picture': return [action('enlarge'), action('save'), action('continue')];
    case 'code': return [action('open', !result.written.length), action('continue')];
    case 'text': return [action('ask'), action('copy')];
    case 'failed': return [action('retry', !canSend || !result.request), action('continue')];
  }
}

// How long the round took, as the parts the label is written from.
export function elapsed(startedAt: number, endedAt: number) {
  const seconds = Math.max(0, Math.round((endedAt - startedAt) / 1000));
  return { hours: Math.floor(seconds / 3600), minutes: Math.floor(seconds % 3600 / 60), seconds: seconds % 60 };
}
