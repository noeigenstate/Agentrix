import type { ConversationEntry, GitChange } from '../../shared/types';
import { splitNotes } from '../../shared/message-notes.ts';
import { cutOff, wentWrong } from './step-end.ts';

// The steps that check work, by the phrase the activity text gives a command: what was run, and whether it passed.
// Anything else the agent says about its checks is its own word, shown as such.
export const CHECKS = new Set(['运行测试', '检查类型', '构建项目', '检查代码格式']);

type Round = { goal: string; reply: string; written: string[] };
export function lastWhere<T>(items: readonly T[], test: (item: T) => unknown): T | undefined {
  for (let index = items.length - 1; index >= 0; index--) if (test(items[index])) return items[index];
}
// Something asked of the agent that a round answers: an answer you gave the agent's question, a message still queued and one main sent the agent on its
// own (`internal`: a role's or CI's notice, a wake-up) are not.
const internal = (entry: ConversationEntry) => entry.role === 'user' && entry.internal === true;
const asked = (entry: ConversationEntry) => entry.role === 'user' && !entry.answer && !entry.queued && !internal(entry);
// The records carry no turn end, so an answer in words is taken as the end of the round before (a message still queued is not in the conversation yet).
function endedBefore(entries: readonly ConversationEntry[], index: number) {
  for (let before = index - 1; before >= 0; before--) if (!entries[before].queued) return entries[before].role === 'assistant' && !!entries[before].text;
  return false;
}
// Where a round begins: at a message asked of the agent (not one its running turn took, `joined`), or at one main sent on its own once the round before it has ended. One main sent while the agent
// still worked joins that round. The main conversation, its result and the quote all split the rounds by this one rule, so an answer to a notice is never
// drawn as part of, or quoted as the answer to, the owner's message before it.
export const opensRound = (entries: readonly ConversationEntry[], index: number) =>
  asked(entries[index]) && !entries[index].joined || internal(entries[index]) && !entries[index].queued && endedBefore(entries, index);
// before: only the entries ahead of this place are looked at.
function startOf(entries: readonly ConversationEntry[], before = entries.length) {
  for (let index = before - 1; index >= 0; index--) if (opensRound(entries, index)) return index;
  return -1;
}
// The word main sends to go on with a turn that was refused or cut off (carryOn in electron/features/native-session/router.cjs): what it asks is what the
// owner asked before it.
export const goesOn = (text = '') => text.trim() === '继续';
// Where the messages begin that a failed round was to answer: its own start, or that of the round its 继续 went on with.
function askedFrom(entries: readonly ConversationEntry[], start: number): number {
  const before = internal(entries[start]) && goesOn(entries[start].text) ? startOf(entries, start) : -1;
  return before < 0 ? start : askedFrom(entries, before);
}
// When the newest round began (the message that opened it), or null before any round: what the lead sends a role from that moment is this round's.
export const roundStartAt = (entries: readonly ConversationEntry[]) => { const start = startOf(entries); return start >= 0 ? entries[start].at : null; };
// Whether the agent's turn is still open at the end: the newest entry is the agent's, or a message main sent that joined its round.
export const turnOpen = (entries: readonly ConversationEntry[]) => {
  const last = entries.length - 1;
  return last >= 0 && (entries[last].role !== 'user' || internal(entries[last]) && !opensRound(entries, last));
};
// A step whose end its source could not confirm (a native session's "unknown": a lost frame, a "!" command of uncertain result) is neither done nor failed.
// The flag is set only by that source; a failed step is a failure whatever else it says.
export const unconfirmed = (tool?: ConversationEntry['tool']) => !!tool && !tool.failed && (tool as { unconfirmed?: boolean }).unconfirmed === true;
// A check that was cut off proves as little.
const unproved = (tool: ConversationEntry['tool']) => unconfirmed(tool) || cutOff(tool);
export const writtenBy = (round: readonly ConversationEntry[]) => [...new Set(round.flatMap(entry => entry.tool?.done && !entry.tool.failed && !unconfirmed(entry.tool) ? entry.tool.written ?? [] : []))];
// The steps of a round that check work, in the order they ran.
const checksOf = (round: readonly ConversationEntry[]) => round.flatMap(({ id, tool }) =>
  tool?.kind === 'command' && tool.phrase && CHECKS.has(tool.phrase) ? [{ id, tool, phrase: tool.phrase }] : []);
export type RoundCheck = { id: string; phrase: string; target: string; done: boolean; failed: boolean; unconfirmed?: boolean };
// What a round's own steps prove: its checks by how each one last ended, and how many files it changed. The same command run again is the same check; one
// whose last run is still going or could not be confirmed is neither passed nor failed. Never read from the agent's words.
export type RoundFacts = { passed: number; failed: number; files: number; checks: readonly RoundCheck[] };
export function roundFacts(steps: readonly ConversationEntry[]): RoundFacts {
  const last = new Map(checksOf(steps).map(({ id, tool, phrase }) => [`${phrase}\n${tool.target.trim()}`, { id, phrase, target: tool.target, done: tool.done, failed: wentWrong(tool),
    ...(unproved(tool) || !tool.done && !tool.failed ? { unconfirmed: true } : {}) }]));
  const checks: RoundCheck[] = [...last.values()], failed = checks.filter(check => check.failed).length;
  return { passed: checks.filter(check => !check.failed && !check.unconfirmed).length, failed, files: writtenBy(steps).length, checks };
}
// Whether a round's last record is its answer: words, shown whole. One that ended on anything else has none.
export const isAnswer = (last: ConversationEntry | undefined) => last?.role === 'assistant' && !!last.text && !last.omitted;
const replyOf = (round: readonly ConversationEntry[]) => lastWhere(round, entry => entry.role === 'assistant' && entry.text);

// What the round was asked: the message that opened it and those that joined it. A message main sent is left out: its words are not the owner's to show or
// send again.
const requestOf = (entries: readonly ConversationEntry[], start: number) =>
  start < 0 ? '' : entries.slice(start).flatMap(entry => asked(entry) && splitNotes(entry.text ?? '').text || []).join('\n\n');

// What the round did, from the agent's own conversation: the last thing you asked, the answer it ended on, and the
// files its steps wrote.
export function lastRound(entries: readonly ConversationEntry[]): Round {
  const start = startOf(entries), round = entries.slice(start + 1);
  return { goal: requestOf(entries, start), reply: replyOf(round)?.text ?? '', written: writtenBy(round) };
}

const STATE: Record<string, string> = { M: '修改', A: '新增', D: '删除', R: '重命名', C: '复制', U: '冲突', '?': '新文件' };
// A changed file's state in Git, the way the review card names it.
export const changeLabel = (change: Pick<GitChange, 'untracked' | 'index' | 'worktree'>) =>
  change.untracked ? STATE['?'] : STATE[(change.worktree.trim() || change.index.trim())[0]] ?? change.worktree;

export type ResultKind = 'picture' | 'code' | 'text' | 'failed';
// What the source of a round said about how it ended, in the words the row shows (a native session's turn.completed; a terminal session has none):
// how long the round took in milliseconds, the spend and the tokens as text, and the sentence for a round that did not complete. A fact the source did
// not give is absent, never zero.
export type ResultFacts = { durationMs?: number | null; spend?: string; tokens?: string; message?: string };
// A message the round answers, as its record has it: the owner's, Agentrix's notice or a planner's (sender), with its pictures. inserted: sent while the round ran.
export type RoundAsk = { id: string; text: string; images?: string[]; imagesOmitted?: boolean; at: number; sender?: ConversationEntry['sender']; inserted: boolean };
// The message that opened the round and those that joined it, oldest first, whatever the agent said between them. A message that opens a round ends the one
// before it, answered, stopped or failed alike (opensRound), so an earlier round's message is never quoted as this one's. A round a message main sent began
// quotes only what joined it.
function asksOf(entries: readonly ConversationEntry[], start: number): RoundAsk[] {
  return entries.slice(start).filter(asked).map((entry, order) => {
    const { id, text = '', images, at, sender } = entry, omitted = (entry as { imagesOmitted?: boolean }).imagesOmitted;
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
  // The step a failed round ended on, with its phrase and the first line it printed: the conversation shows no step, so the result names it (ResultLead).
  failedStep?: { target: string; phrase?: string; reason: string };
  facts?: ResultFacts;
  // The round closed on its answer, whose tags open the checks (reply-lead.ts).
  answered?: true;
  // The round failed with nothing of the agent's after its last message, so no turn is there to carry the row: the view draws it by itself.
  unanswered?: true;
};

// The first line a step printed, cut to one short sentence: why it failed.
export const failureReason = (output: string) => { const line = output.split(/\r?\n/).find(row => row.trim())?.trim() || ''; return line.length > 140 ? `${line.slice(0, 139)}…` : line; };

// The latest round, once it has ended: its kind and what it left. Null while the agent works or waits (nothing to hand
// in yet), and for a round that left neither a reply, a picture nor files, unless its source says it failed (`unanswered`). Only this round carries the result card.
// failure: how the round failed when the source says so (a native session's turn.completed), when no step of it did.
// facts: what that source said about the end; stopped: the source says the round was stopped, which it is even when its last step failed.
export function latestResult(entries: readonly ConversationEntry[], { idle, interrupted, failure: reported = '', facts, stopped = false }: { idle: boolean; interrupted: boolean; failure?: string; facts?: ResultFacts; stopped?: boolean }): LatestResult | null {
  const start = startOf(entries);
  if (!idle || start < 0) return null;
  // A message main sent on its own is drawn nowhere, so a failure told on one would be seen by nobody: it stands on what came before it.
  const failed = !!reported && !stopped, round = entries.slice(start + 1), last = failed ? lastWhere(round, entry => entry.role !== 'user' || asked(entry)) : round.at(-1);
  const from = failed ? askedFrom(entries, start) : start, request = requestOf(entries, from), asks = asksOf(entries, from);
  // A round that stopped at a message that joined it never answered that message, so it has nothing to hand in.
  if (!last || last.joined) {
    const { id, at } = last ?? entries[start];
    return !failed ? null : { kind: 'failed', anchor: id, request, startedAt: entries[start].at, endedAt: at, asks,
      reply: '', written: [], checks: [], picture: null, failure: reported, unanswered: true };
  }
  const reply = replyOf(round);
  const base = {
    request, startedAt: entries[start].at, endedAt: last.at, asks, reply: reply?.text ?? '', written: writtenBy(round),
    checks: checksOf(round).map(({ id, tool, phrase }) => ({ id, phrase, target: tool.target, done: tool.done, failed: wentWrong(tool),
      ...(unproved(tool) ? { unconfirmed: true } : {}) })),
    ...(facts ? { facts } : {}), ...(isAnswer(last) ? { answered: true as const } : {}),
  };
  const step = !stopped && wentWrong(last.tool) ? last.tool! : null;
  const failedStep = step && { target: step.target, ...(step.phrase ? { phrase: step.phrase } : {}), reason: failureReason(step.output || '') };
  const failure = failedStep?.target ?? (stopped ? '' : reported);
  // A round that ended on a step cut off before it ended was cut off with it, whatever its source says or leaves out.
  if (interrupted || failure || cutOff(last.tool)) return { ...base, kind: 'failed', anchor: last.id, picture: null, failure, ...(failedStep ? { failedStep } : {}) };
  const drawn = lastWhere(round, entry => entry.generated && entry.images?.[0]);
  if (drawn) return { ...base, kind: 'picture', anchor: drawn.id, picture: drawn.generated!, failure: '' };
  if (base.written.length) return { ...base, kind: 'code', anchor: last.id, picture: null, failure: '' };
  return reply ? { ...base, kind: 'text', anchor: reply.id, picture: null, failure: '' } : null;
}

// Whether a round failed with no message of the owner's to send again: one a notice of main's began.
const asksNothing = ({ failure, request, asks }: LatestResult) => !!failure && !request && !asks.length;
// Whether pictures of what the round was asked are gone: it cannot be sent again as it was, so it has no retry and the owner is told to attach them again.
export const lacksPictures = ({ kind, asks }: Pick<LatestResult, 'kind' | 'asks'>) => kind === 'failed' && asks.some(ask => ask.imagesOmitted);
export type ResultAction = 'enlarge' | 'save' | 'open' | 'continue' | 'ask' | 'copy' | 'retry';
// The buttons under a result, in order, and which of them can act now. A picture an SSH agent drew is saved after it is
// read back over the connection; a retry sends the request again, so only while the agent sits at its input.
// writes: false where the owner has no message box to go on in (the manager's conversation).
export function resultActions(result: LatestResult, { canSend, writes = true }: { canSend: boolean; writes?: boolean }): { id: ResultAction; disabled: boolean }[] {
  if (!writes) return resultActions(result, { canSend }).filter(({ id }) => id !== 'ask' && id !== 'continue' && id !== 'retry');
  const action = (id: ResultAction, disabled = false) => ({ id, disabled });
  switch (result.kind) {
    case 'picture': return [action('enlarge'), action('save'), action('continue')];
    case 'code': return [action('open', !result.written.length), action('continue')];
    case 'text': return [action('ask'), action('copy')];
    case 'failed': return [...lacksPictures(result) || asksNothing(result) ? [] : [action('retry', !canSend || !result.request && !result.asks.some(ask => ask.images?.length))], action('continue')];
  }
}

// How long the round took, as the parts the label is written from.
export function elapsed(startedAt: number, endedAt: number) {
  const seconds = Math.max(0, Math.round((endedAt - startedAt) / 1000));
  return { hours: Math.floor(seconds / 3600), minutes: Math.floor(seconds % 3600 / 60), seconds: seconds % 60 };
}
