// The room's live voices in the current conversation, from main's `room:entries` packets (electron/app/room-entries.cjs): the lead's dispatch of a run,
// the run's question and handback, a role's answer to the owner, the owner's words to a role, and the roles' talk. A repeated id is an update. One run is one
// item that changes in place (never a second bubble), each role holds at most one item in progress, and tool steps never enter. Pure, so the view and its
// tests share it.
import type { RoomAgentSpeaker, RoomBlock, RoomEntry, RoomSpeaker } from '../../shared/room-types';

export type RunState = 'running' | 'waiting' | 'done' | 'failed' | 'stopped';
// The blocks the room adds to a record (the contract in .test-output/plans/room-contract.md), read here until src/shared/room-types.ts carries them.
export type LiveBlock =
  // speaker: the role sent (older records have none; the view then names it by its seat).
  | { kind: 'dispatch'; runId: string; seat: string; title: string; state: RunState; readOnly: boolean; startedAt: number; endedAt: number | null;
      speaker?: RoomAgentSpeaker | null }
  | { kind: 'role-question'; runId: string; text: string; awaiting: 'owner' | 'lead' }
  | { kind: 'handback'; runId: string; summary: string; changedFiles: number; checks: { passed: number; failed: number }; needsDecision: number }
  | { kind: 'role-talk'; askId: string; from: RoomAgentSpeaker; to: RoomAgentSpeaker; question: string; answer: string | null };
export type LiveEntry = Omit<RoomEntry, 'blocks'> & { blocks: ReadonlyArray<RoomBlock | LiveBlock>; replyTo?: { entryId: string; excerpt: string } | null };
export type RoomEntriesPacket = { projectId: string; terminalId: string; entries: LiveEntry[] };

type Of<K extends LiveBlock['kind']> = Extract<LiveBlock, { kind: K }>;
// mentionsOwner: main marked the entry as calling the owner (@主人); the view marks that paragraph.
type Said<K extends LiveBlock['kind']> = { block: Of<K>; speaker: RoomAgentSpeaker | null; at: number | null; mentionsOwner: boolean };
// others: the role's other runs in progress, drawn on this one item; current: the newest item in progress, the one a small card shows.
export type RunItem = { kind: 'run'; key: string; at: number | null; runId: string; seat: string | null; dispatch: Of<'dispatch'> | null; lead: RoomAgentSpeaker | null;
  question: Said<'role-question'> | null; handback: Said<'handback'> | null; speaker: RoomAgentSpeaker | null; others: number; current: boolean };
export type TalkItem = { kind: 'talk'; key: string; at: number | null; from: RoomAgentSpeaker; to: RoomAgentSpeaker; talks: Array<Of<'role-talk'> & { mentionsOwner: boolean }> };
// to: the seats the owner's message went to (null for a run main named whose seat is not in the room's entries); images and imagesOmitted as the record keeps them.
export type SayItem = { kind: 'say'; key: string; at: number | null; speaker: RoomSpeaker; text: string; replyTo: { entryId: string; excerpt: string; at: number | null } | null;
  to: Array<string | null>; images: string[]; imagesOmitted: boolean; mentionsOwner: boolean };
export type LiveItem = RunItem | TalkItem | SayItem;

export const paneKey = (projectId: string, terminalId: string) => JSON.stringify([projectId, terminalId]);
// Main names a record of the room by its message as `<segment>:room:<message>` and a live entry by the message alone; both are the same entry.
export const roomKey = (id: string) => { const at = id.lastIndexOf(':room:'); return at < 0 ? id : id.slice(at + ':room:'.length); };
const usable = (entry: unknown): entry is LiveEntry => !!entry && typeof (entry as LiveEntry).id === 'string' && Array.isArray((entry as LiveEntry).blocks)
  && !!(entry as LiveEntry).speaker && typeof (entry as LiveEntry).speaker === 'object';

// A packet's entries into their pane, each id once (the newest wins); a packet with nothing usable gives back the same panes.
export function mergePacket(panes: ReadonlyMap<string, ReadonlyMap<string, LiveEntry>>, packet: unknown): ReadonlyMap<string, ReadonlyMap<string, LiveEntry>> {
  const { projectId, terminalId, entries } = (packet ?? {}) as Partial<RoomEntriesPacket>;
  if (typeof projectId !== 'string' || typeof terminalId !== 'string' || !Array.isArray(entries)) return panes;
  const fresh = entries.filter(usable);
  if (!fresh.length) return panes;
  const key = paneKey(projectId, terminalId), pane = new Map(panes.get(key));
  for (const entry of fresh) pane.set(entry.id, entry);
  return new Map(panes).set(key, pane);
}

const IN_PROGRESS = new Set<RunState>(['running', 'waiting']);
const latest = (...times: Array<number | null | undefined>) => times.reduce<number | null>((max, time) => time != null && (max == null || time > max) ? time : max, null);
const agentOf = (speaker: RoomSpeaker) => speaker.kind === 'agent' ? speaker : null;
const liveBlock = (entry: LiveEntry) => entry.blocks.find((block): block is LiveBlock => ['dispatch', 'role-question', 'handback', 'role-talk'].includes(block.kind));
const words = (entry: LiveEntry) => entry.blocks.flatMap(block => block.kind === 'text' && block.text.trim() ? [block.text] : []).join('\n\n');
const byTime = (a: { at: number | null }, b: { at: number | null }) => (a.at ?? Infinity) - (b.at ?? Infinity);

// A run's parts as one item. Its question shows while the run waits (or, for a run with no dispatch line, until it hands back); a handback ends it.
function runItems(entries: readonly LiveEntry[]): RunItem[] {
  const runs = new Map<string, RunItem>();
  const runOf = (runId: string) => runs.get(runId) ?? runs.set(runId, { kind: 'run', key: `run:${runId}`, at: null, runId, seat: null, dispatch: null, lead: null,
    question: null, handback: null, speaker: null, others: 0, current: false }).get(runId)!;
  for (const entry of entries) {
    const block = liveBlock(entry), speaker = agentOf(entry.speaker);
    if (!block || block.kind === 'role-talk') continue;
    const run = runOf(block.runId);
    run.at = latest(run.at, entry.at);
    // The role sent answers from the start in its own name; its own question or handback, when it speaks, names it after that.
    if (block.kind === 'dispatch') { run.dispatch = block; run.lead = speaker; run.seat = block.seat; run.speaker ??= block.speaker ?? null; continue; }
    run.speaker = speaker ?? run.speaker; run.seat ??= speaker?.seatId ?? null;
    const said = { speaker, at: entry.at, mentionsOwner: entry.mentionsOwner === true };
    if (block.kind === 'handback') run.handback = { block, ...said };
    else if (!run.question || (entry.at ?? 0) >= (run.question.at ?? 0)) run.question = { block, ...said };
  }
  for (const run of runs.values()) if (run.handback || run.dispatch && run.dispatch.state !== 'waiting') run.question = null;
  return [...runs.values()];
}

const inProgress = (run: RunItem) => run.dispatch ? IN_PROGRESS.has(run.dispatch.state) : !run.handback;
const awaitsOwner = (run: RunItem) => run.question?.block.awaiting === 'owner' ? 1 : 0;

// Each role keeps one item in progress: the run that waits on the owner, else its newest; the others are counted on it.
function onePerRole(runs: RunItem[]): RunItem[] {
  const kept = new Map<string, RunItem>(), dropped = new Set<RunItem>();
  for (const run of runs.filter(inProgress)) {
    const seat = run.seat ?? run.runId, held = kept.get(seat);
    if (!held) { kept.set(seat, run); continue; }
    const owner = awaitsOwner(run) - awaitsOwner(held), prefer = owner ? owner > 0 : (run.at ?? 0) > (held.at ?? 0);
    const [keep, drop] = prefer ? [run, held] : [held, run];
    keep.others = held.others + 1; drop.others = 0;
    kept.set(seat, keep); dropped.add(drop);
  }
  const shown = runs.filter(run => !dropped.has(run)), newest = shown.filter(inProgress).sort(byTime).at(-1);
  if (newest) newest.current = true;
  return shown;
}

// The roles' talk: one line per asking role and the role asked, for as long as no other pair talks between them.
function talkItems(entries: readonly LiveEntry[]): TalkItem[] {
  const items: TalkItem[] = [];
  for (const entry of entries) {
    const block = liveBlock(entry);
    if (block?.kind !== 'role-talk') continue;
    const last = items.at(-1), pair = (item: TalkItem) => item.from.seatId === block.from.seatId && item.to.seatId === block.to.seatId;
    const talk = { ...block, mentionsOwner: entry.mentionsOwner === true };
    if (last && pair(last)) last.talks.push(talk);
    else items.push({ kind: 'talk', key: `talk:${block.askId}`, at: entry.at, from: block.from, to: block.to, talks: [talk] });
  }
  return items;
}

// What a role or the owner said in the room in words and pictures: the lead's own words are its conversation's, so is an owner's message the lead got as
// well (withLead, drawn there with every mark), and a record of tool steps alone says nothing.
function sayItems(entries: readonly LiveEntry[]): SayItem[] {
  const at = new Map(entries.map(entry => [entry.id, entry.at]));
  const seats = new Map(entries.flatMap(entry => { const block = liveBlock(entry); return block?.kind === 'dispatch' ? [[block.runId, block.seat] as const] : []; }));
  return entries.flatMap(entry => {
    const text = words(entry), speaker = entry.speaker, pictures = entry.blocks.flatMap(block => block.kind === 'images' ? block.items.map(item => item.src) : []);
    const imagesOmitted = !pictures.length && entry.blocks.some(block => block.kind === 'images' && block.omitted);
    if (!text && !pictures.length && !imagesOmitted || liveBlock(entry) || entry.withLead || speaker.kind === 'system' || speaker.kind === 'agent' && speaker.role === 'lead') return [];
    const replyTo = entry.replyTo ? { ...entry.replyTo, at: at.get(entry.replyTo.entryId) ?? entry.at } : null;
    const to = (entry.targets ?? []).map(target => 'seat' in target ? target.seat : seats.get(target.runId) ?? null);
    return [{ kind: 'say' as const, key: entry.id, at: entry.at, speaker, text, replyTo, to, images: pictures, imagesOmitted, mentionsOwner: speaker.kind === 'agent' && entry.mentionsOwner === true }];
  });
}

// The owner's messages this window sent and still draws as its own bubbles (with their receipts and pictures): the room's copy of one is left out. Before
// main answers, the bubble has no message id yet, and the room's copy is the owner's record with the same words.
export function withoutSent(items: readonly LiveItem[], sent: ReadonlyArray<{ messageId: string | null; text: string }>): LiveItem[] {
  if (!sent.length) return [...items];
  const ids = new Set(sent.flatMap(message => message.messageId ? [message.messageId] : [])), sending = new Set(sent.flatMap(message => message.messageId ? [] : [message.text]));
  return items.filter(item => item.kind !== 'say' || item.speaker.kind !== 'owner' || !ids.has(roomKey(item.key)) && !sending.has(item.text));
}

// Every item of a pane, in time order (one with no time last).
export function liveItems(entries: Iterable<LiveEntry>): LiveItem[] {
  const sorted = [...entries].sort(byTime);
  // A talk line is placed among the other items by its first time.
  const talk = talkItems(sorted), rest: LiveItem[] = [...onePerRole(runItems(sorted)), ...sayItems(sorted)];
  return [...rest, ...talk].sort(byTime);
}
