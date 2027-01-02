// The room's live voices in the current conversation, from main's `room:entries` packets (electron/app/room-entries.cjs): the lead's dispatch of a run,
// the run's question and handback, a role's answer to the owner and the owner's words to a role. A repeated id is an update. One run is one item that
// changes in place (never a second bubble), each role holds at most one item in progress, and tool steps never enter. The roles' talk among themselves is
// private: it goes to the member windows of its two runs (runTalk), and only its words that call the owner (@主人) are said in the room, with one quiet
// line when a role woke an idle colleague to ask it (WakeItem). Pure, so the views and their tests share it.
import { isStart, knowRuns, mergeWords, perPerson, personOf, samePerson, seatOf, type RoomAgentSpeaker, type RoomBlock, type RoomDelivery, type RoomDeliveryStatus,
  type RoomEntry, type RoomSpeaker, type RoomTarget, type RoomTold, type TeamChangeBlock } from '../../shared/room-types.ts';
import { ownerAskParts } from '../../shared/owner-mention.ts';
import { SEAT_OF } from '../../shared/position-panes.ts';
import { baseSeatId } from '../../shared/role-steps.ts';
import type { AgentCall, DiscussionRef, Workspace } from '../../shared/types';

export type RunState = 'running' | 'waiting' | 'done' | 'failed' | 'stopped';
// What a run that has not ended does, by main's workspace (run-waits.ts); waiting: for the owner.
export type RunDoing = 'waiting' | 'stuck' | 'running';
// The blocks the room adds to a record (the contract in .test-output/plans/room-contract.md), read here until src/shared/room-types.ts carries them.
export type LiveBlock =
  // speaker: the role sent (older records have none; the view then names it by its seat).
  // toOwner: the lead passed the owner's task through, and the run answers the owner.
  | { kind: 'dispatch'; runId: string; seat: string; title: string; state: RunState; readOnly: boolean; startedAt: number; endedAt: number | null;
      speaker?: RoomAgentSpeaker | null; toOwner?: boolean; discussion?: DiscussionRef }
  | { kind: 'role-question'; runId: string; text: string; awaiting: 'owner' | 'lead' }
  | Extract<RoomBlock, { kind: 'handback' }>
  | Extract<RoomBlock, { kind: 'run-stop' }>
  | TeamChangeBlock
  // woke: the asked role was idle, and main started it to answer.
  | { kind: 'role-talk'; askId: string; from: RoomAgentSpeaker; to: RoomAgentSpeaker; question: string; answer: string | null;
      answeredAt?: number | null; woke?: boolean };
export type LiveEntry = Omit<RoomEntry, 'blocks'> & { blocks: ReadonlyArray<RoomBlock | LiveBlock>; replyTo?: { entryId: string; excerpt: string } | null };
// replace: the pane's entries are these alone (a new conversation began: none of the old one stays on screen); otherwise they join the pane's.
// conversation: the one the pane is in now, null for none (room-types.ts, nowIn).
export type RoomEntriesPacket = { projectId: string; terminalId: string; entries: LiveEntry[]; replace?: boolean; conversation?: string | null };

type Of<K extends LiveBlock['kind']> = Extract<LiveBlock, { kind: K }>;
// mentionsOwner: main marked the entry as calling the owner (@主人); the view marks that paragraph.
type Said<K extends LiveBlock['kind']> = { block: Of<K>; speaker: RoomAgentSpeaker | null; at: number | null; mentionsOwner: boolean };
// others: the role's other runs in progress, drawn on this one item; current: the newest item in progress, the one a small card shows; stop: the run was
// stopped midway, a change of task with nothing handed back; stuck: main found it stuck (withDoing); decision: the question main recorded for the lead with a handback that leaves decisions
// (its first decision's words), said in the report rather than as a question; mine: a message of the owner's started it; behind: the others
// themselves, for the conversation that says each of them (ownerItems).
export type RunItem = { kind: 'run'; key: string; at: number | null; runId: string; seat: string | null; dispatch: Of<'dispatch'> | null; lead: RoomAgentSpeaker | null;
  question: Said<'role-question'> | null; handback: Said<'handback'> | null; decision: Said<'role-question'> | null; stop: Of<'run-stop'> | null;
  speaker: RoomAgentSpeaker | null; others: number; current: boolean; mine?: true; stuck?: true; behind?: RunItem[] };
// to: the seats the owner's message went to (null for a run main named whose seat is not in the room's entries); deliveries: main's receipt for each,
// by the same seat; images: the previews the record keeps, imageCount: how many pictures the message had, imagesOmitted: no preview of them was kept.
export type SayItem = { kind: 'say'; key: string; at: number | null; speaker: RoomSpeaker; text: string; replyTo: { entryId: string; excerpt: string; at: number | null } | null;
  to: Array<string | null>; deliveries: SeatDelivery[]; images: string[]; imageCount: number; imagesOmitted: boolean; mentionsOwner: boolean };
// Main's receipt for one member, by its seat: its status and reason, when its wait for an offline member ends, the role whose file changes it queues
// behind, why the run is read-only, and the message that sent it again since. runId: the run it started or resumed, or the one main names it by where the room
// does not know its seat; copy: the run of the copy the owner chose.
export type SeatDelivery = { seat: string | null; status: RoomDeliveryStatus; runId?: string; copy?: { runId: string } }
  & Pick<RoomDelivery, 'reason' | 'expiresAt' | 'blockedBy' | 'receiver' | 'accessNote' | 'resentAs'>;
// A role woke an idle colleague to ask it something: one quiet line of who asked whom; the talk itself is in the member windows.
export type WakeItem = { kind: 'wake'; key: string; at: number | null; from: RoomAgentSpeaker; to: RoomAgentSpeaker };
// A change the lead made to the team, or asks the owner for: one line that main's update of its entry changes in place.
export type TeamItem = { kind: 'team'; key: string; at: number | null; change: TeamChangeBlock };
// Several researchers on one question: their runs, by when each began. It stands where it began while one is at work, then where the last one ended.
export type DiscussionItem = Omit<DiscussionRef, 'id'> & { kind: 'discussion'; key: string; at: number | null; runs: RunItem[]; current: boolean };
export type LiveItem = RunItem | SayItem | WakeItem | TeamItem | DiscussionItem;
// One message of the roles' talk as a member window draws it: who said it to whom, its words, and each side's task title, given only while that side's
// seat had more than one role at work when the talk began (and its dispatch is in the room); null when one role of the seat worked, or the room holds no
// dispatch for that run, so the view names the seat alone and never guesses.
export type TalkMessage = { key: string; at: number | null; speaker: RoomAgentSpeaker; to: RoomAgentSpeaker; text: string; speakerTask: string | null;
  toTask: string | null; mentionsOwner: boolean };

export const paneKey = (projectId: string, terminalId: string) => JSON.stringify([projectId, terminalId]);
export const paneTerminal = (key: string): string => JSON.parse(key)[1];
// Main names a record of the room by its message as `<segment>:room:<message>` and a live entry by the message alone; both are the same entry.
export const roomKey = (id: string) => { const at = id.lastIndexOf(':room:'); return at < 0 ? id : id.slice(at + ':room:'.length); };
export const usable = (entry: unknown): entry is LiveEntry => !!entry && typeof (entry as LiveEntry).id === 'string' && Array.isArray((entry as LiveEntry).blocks)
  && !!(entry as LiveEntry).speaker && typeof (entry as LiveEntry).speaker === 'object';

// Whose each run is, wherever an entry has the run beside its seat: the lead's dispatch of it, the role's own words, main's receipt for the role.
const runsIn = ({ speaker, blocks, deliveries = [] }: LiveEntry): Array<readonly [string | null, string | null]> => {
  const agents = [speaker, ...blocks.flatMap(block => block.kind === 'role-talk' ? [block.from, block.to] : [])].flatMap(each => each.kind === 'agent' ? [[each.runId, each.seatId] as const] : []);
  return [...agents, ...blocks.flatMap(block => block.kind === 'dispatch' || block.kind === 'run-stop' ? [[block.runId, block.seat] as const] : []),
    ...deliveries.map(({ runId, target }) => [runId, target.runId ? null : seatOf(target)] as const)];
};
// An owner's message with its members each once, by their seats where they are known (room-types.ts); the same entry when it says so already.
export function bySeat(entry: LiveEntry): LiveEntry {
  const { targets = [], deliveries = [] } = entry;
  if (![...targets, ...deliveries.map(({ target }) => target)].some(target => !('seat' in target) && seatOf(target))) return entry;
  const people = new Map(targets.map((target): [string, RoomTarget] => { const seat = seatOf(target); return [personOf(target), seat ? { seat } : target]; }));
  return { ...entry, ...(entry.targets && { targets: [...people.values()] }), ...(entry.deliveries && { deliveries: [...perPerson(deliveries)] }) };
}
// Entries as the window holds them: what they tell of the runs is learned first, so each names its members as the window knows them by then.
export function asHeld(entries: readonly LiveEntry[]): LiveEntry[] { knowRuns(entries.flatMap(runsIn)); return entries.map(bySeat); }

// What entries say of the owner's messages to members, by the message's id, those the lead got as well included; null when they say nothing of any. The send
// records and the bubbles take it as it comes (ROOM_TOLD), before the pane does.
export function toldBy(terminalId: string, entries: readonly LiveEntry[]): RoomTold | null {
  const messages = entries.flatMap(({ id, speaker, deliveries }) => speaker.kind === 'owner' && deliveries?.length ? [{ messageId: roomKey(id), deliveries }] : []);
  return messages.length ? { terminalId, messages } : null;
}

// An entry that came in place of the one held: main's receipts are merged member by member, as a bubble's are, so an older push that comes late takes none back.
// Main says which messages are of an earlier segment (earlier) only as it answers the read; one it tells of again later stays one all the same.
export function inPlaceOf<T extends { deliveries?: RoomDelivery[]; earlier?: true }>(held: T | undefined, entry: T): T {
  return held?.deliveries ? { ...entry, ...(held.earlier && { earlier: true }), deliveries: [...mergeWords(held.deliveries, entry.deliveries ?? [], samePerson)] } : entry;
}

export const entryKey = ({ id, speaker }: LiveEntry) => speaker.kind === 'owner' ? roomKey(id) : id;

// A dispatch keeps its start time and a talk its question time even after the run ends or the answer comes.
function progressOf(entry: LiveEntry) {
  const block = liveBlock(entry);
  if (block?.kind === 'dispatch') return { open: IN_PROGRESS.has(block.state), at: block.endedAt ?? entry.at };
  if (block?.kind === 'role-talk') return { open: block.answer === null, at: block.answeredAt ?? entry.at };
  if (block?.kind === 'team-change') return { open: block.state === 'asking', at: entry.at };
  return { open: false, at: block?.kind === 'run-stop' ? block.endedAt ?? entry.at : entry.at };
}

// Either the read or the push may have seen the entry last. Keep an end over work in progress, then the later event, then the push on a tie.
function mergeRead(pushed: LiveEntry, read: LiveEntry): LiveEntry {
  const a = progressOf(pushed), b = progressOf(read);
  const takeRead = a.open !== b.open ? a.open : a.at != null && b.at != null && b.at > a.at;
  const merged = takeRead ? inPlaceOf(pushed, read) : inPlaceOf(read, pushed);
  return read.earlier && !merged.earlier ? { ...merged, earlier: true } : merged;
}

// A packet's entries into their pane, each id once, an owner's message by whichever of its two main names it (the newest wins, but for its receipts: inPlaceOf);
// a packet with nothing usable gives back the same panes. A replacing packet stands for the pane's whole cache: its usable entries alone, none clearing the pane.
export function mergePacket(panes: ReadonlyMap<string, ReadonlyMap<string, LiveEntry>>, packet: unknown,
  pushed?: ReadonlySet<string>): ReadonlyMap<string, ReadonlyMap<string, LiveEntry>> {
  const { projectId, terminalId, entries, replace } = (packet ?? {}) as Partial<RoomEntriesPacket>;
  if (typeof projectId !== 'string' || typeof terminalId !== 'string' || !Array.isArray(entries)) return panes;
  const fresh = entries.filter(usable), key = paneKey(projectId, terminalId);
  if (replace === true) return !fresh.length && !panes.get(key)?.size ? panes : new Map(panes).set(key, new Map(fresh.map(entry => [entryKey(entry), entry])));
  if (!fresh.length) return panes;
  const pane = new Map(panes.get(key));
  for (const entry of fresh) {
    const id = entryKey(entry), held = pane.get(id);
    pane.set(id, held && pushed?.has(id) ? mergeRead(held, entry) : inPlaceOf(held, entry));
  }
  return new Map(panes).set(key, pane);
}

const IN_PROGRESS = new Set<RunState>(['running', 'waiting']);
const latest = (...times: Array<number | null | undefined>) => times.reduce<number | null>((max, time) => time != null && (max == null || time > max) ? time : max, null);
const agentOf = (speaker: RoomSpeaker) => speaker.kind === 'agent' ? speaker : null;
const liveBlock = (entry: LiveEntry) => entry.blocks.find((block): block is LiveBlock => ['dispatch', 'role-question', 'handback', 'run-stop', 'role-talk', 'team-change'].includes(block.kind));
const words = (entry: LiveEntry) => entry.blocks.flatMap(block => block.kind === 'text' && block.text.trim() ? [block.text] : []).join('\n\n');
const byTime = (a: { at: number | null }, b: { at: number | null }) => (a.at ?? Infinity) - (b.at ?? Infinity);

const stopOf = ({ runId, seat, title, startedAt, endedAt }: Of<'dispatch'>, changedFiles: number): Of<'run-stop'> =>
  ({ kind: 'run-stop', runId, seat, title, startedAt, endedAt, changedFiles });

// A handback that leaves decisions comes with main's question to the lead, recorded at the run's end: its words are the first decision. An earlier
// question of the run (asked while it worked) is never taken for it.
const decisionOf = ({ handback, question }: RunItem) => handback && handback.block.needsDecision > 0 && question?.block.awaiting === 'lead'
  && question.at != null && handback.at != null && question.at >= handback.at ? question : null;

// The runs the owner's messages to members started, by main's receipts; one a message only reached is still the lead's.
const ownerRuns = (entries: readonly LiveEntry[]): ReadonlySet<string> => new Set(entries.flatMap(({ speaker, deliveries = [] }) => speaker.kind === 'owner'
  ? deliveries.flatMap(({ status, runId }) => isStart(status) && runId ? [runId] : []) : []));

// A run's parts as one item. Its question shows while the run waits (or, for a run with no dispatch line, until it hands back); a handback or a stop
// ends it. A stopped run is a change of task even in a record from before main told the two apart: the empty report kept for it gives only its files.
function runItems(entries: readonly LiveEntry[], mine = ownerRuns(entries)): RunItem[] {
  const runs = new Map<string, RunItem>();
  const runOf = (runId: string) => runs.get(runId) ?? runs.set(runId, { kind: 'run', key: `run:${runId}`, at: null, runId, seat: null, dispatch: null, lead: null,
    question: null, handback: null, decision: null, stop: null, speaker: null, others: 0, current: false, ...(mine.has(runId) && { mine: true as const }) }).get(runId)!;
  for (const entry of entries) {
    const block = liveBlock(entry), speaker = agentOf(entry.speaker);
    if (!block || block.kind === 'role-talk' || block.kind === 'team-change') continue;
    const run = runOf(block.runId);
    // A dispatch keeps its start time in the record; ended, the run stands where it ended, also with nothing handed back.
    run.at = latest(run.at, progressOf(entry).at);
    // The role sent answers from the start in its own name; its own question or handback, when it speaks, names it after that.
    if (block.kind === 'dispatch') { run.dispatch = block; run.lead = speaker; run.seat = block.seat; run.speaker ??= block.speaker ?? null; continue; }
    run.speaker = speaker ?? run.speaker; run.seat ??= speaker?.seatId ?? null;
    const said = { speaker, at: entry.at, mentionsOwner: entry.mentionsOwner === true };
    if (block.kind === 'run-stop') run.stop = block;
    else if (block.kind === 'handback') run.handback = { block, ...said };
    else if (!run.question || (entry.at ?? 0) >= (run.question.at ?? 0)) run.question = { block, ...said };
  }
  for (const run of runs.values()) {
    if (run.dispatch?.state === 'stopped') run.stop ??= stopOf(run.dispatch, run.handback?.block.changedFiles ?? 0);
    if (run.stop) run.handback = null;
    run.decision = decisionOf(run);
    if (run.handback || run.stop || run.dispatch && run.dispatch.state !== 'waiting') run.question = null;
  }
  return [...runs.values()];
}

export const inProgress = (run: RunItem) => run.dispatch ? IN_PROGRESS.has(run.dispatch.state) : !run.handback && !run.stop;
export const discussing = ({ runs }: DiscussionItem) => runs.some(inProgress);
const topicOf = (run: RunItem) => run.dispatch?.discussion;
const startOf = (run: RunItem) => run.dispatch?.startedAt ?? run.at ?? Infinity;
// A run that waits on the owner; only room history saved by older versions holds the question it asks.
const awaitsOwner = (run: RunItem) => inProgress(run) && (run.question ? run.question.block.awaiting === 'owner' : run.dispatch?.state === 'waiting');
// How much a run at work is the owner's to see to: one that waits on them, then a stuck one.
export const pressing = (run: RunItem) => awaitsOwner(run) ? 2 : run.stuck ? 1 : 0;
const pressingFirst = (a: RunItem, b: RunItem) => pressing(b) - pressing(a) || (b.at ?? 0) - (a.at ?? 0);

// Each role keeps one item in progress, the most pressing run and then the newest, with those at work counted on it. A run that is the owner's to see to is
// never one of those: it has an item of its own.
function onePerRole(runs: RunItem[]): RunItem[] {
  const seats = new Map<string, RunItem[]>(), dropped = new Set<RunItem>();
  for (const run of runs.filter(inProgress)) { const seat = run.seat ?? run.runId; seats.set(seat, [...seats.get(seat) ?? [], run]); }
  for (const going of seats.values()) {
    const [first, ...rest] = going.sort(pressingFirst), behind = rest.filter(run => !pressing(run));
    if (!behind.length) continue;
    Object.assign(first, { others: behind.length, behind });
    behind.forEach(run => dropped.add(run));
  }
  return runs.filter(run => !dropped.has(run));
}

// The runs of each discussion as one item, whichever roles they are of.
function discussionItems(runs: readonly RunItem[]): DiscussionItem[] {
  const groups = new Map<string, RunItem[]>();
  for (const run of runs) { const id = topicOf(run)?.id; if (id) groups.set(id, [...groups.get(id) ?? [], run]); }
  return [...groups].map(([id, members]) => {
    const { of, question } = topicOf(members[0])!, sorted = [...members].sort((a, b) => startOf(a) - startOf(b));
    return { kind: 'discussion', key: `discussion:${id}`, at: sorted.some(inProgress) ? sorted[0].dispatch!.startedAt : latest(...sorted.map(run => run.at)), of, question,
      runs: sorted, current: false };
  });
}

// The newest item at work, in a list in time order, is the one a small card shows; where a run of the same member, a copy of it included, is the owner's to see
// to, that one is.
function withCurrent(items: LiveItem[]): LiveItem[] {
  const newest = items.filter(item => item.kind === 'run' ? inProgress(item) : item.kind === 'discussion' && discussing(item)).at(-1);
  if (newest?.kind === 'discussion') newest.current = true;
  if (newest?.kind !== 'run') return items;
  const member = baseSeatId(newest.seat), own = items.filter((item): item is RunItem => item.kind === 'run' && inProgress(item) && !!member && baseSeatId(item.seat) === member);
  [newest, ...own].sort(pressingFirst)[0].current = true;
  return items;
}

// A pane's items with what main's workspace says of their runs at work, which the room's records hear nothing of: who waits for the owner and who is stuck. A run
// the workspace does not have stays as its record says.
export function withDoing(items: readonly LiveItem[], doing: Readonly<Record<string, RunDoing>>): LiveItem[] {
  const now = ({ behind: _, stuck: _stuck, ...run }: RunItem): RunItem => {
    const does = run.dispatch && IN_PROGRESS.has(run.dispatch.state) ? doing[run.runId] : undefined, fresh = { ...run, others: 0, current: false };
    if (!does) return fresh;
    const waiting = does === 'waiting';
    return { ...fresh, dispatch: { ...run.dispatch!, state: waiting ? does : 'running' }, question: waiting ? run.question : null, ...(does === 'stuck' && { stuck: true }) };
  };
  const runs = items.flatMap(item => item.kind === 'run' ? [...item.behind ?? [], item].map(now) : []);
  const rest = items.flatMap((item): LiveItem[] => item.kind === 'run' ? [] : [item.kind === 'discussion' ? { ...item, runs: item.runs.map(now), current: false } : item]);
  return withCurrent([...onePerRole(runs), ...rest].sort(byTime));
}

// The title of each side's run, when its seat had another role at work at the talk's time (a run of the seat begun and not yet ended then, or the other
// side of the talk itself): "后端 问 后端" or three 后端 at once name each by its task. A run with no dispatch in the room has no title to give.
function talkTasks(dispatches: ReadonlyArray<Of<'dispatch'>>, from: RoomAgentSpeaker, to: RoomAgentSpeaker, at: number | null) {
  const when = at ?? Infinity;
  const task = (side: RoomAgentSpeaker) => {
    if (!side.runId || !side.seatId) return null;
    const working = new Set(dispatches.filter(run => run.seat === side.seatId && run.startedAt <= when && (run.endedAt ?? Infinity) >= when).map(run => run.runId));
    for (const other of [from, to]) if (other.runId && other.seatId === side.seatId) working.add(other.runId);
    return working.size > 1 ? dispatches.find(run => run.runId === side.runId)?.title ?? null : null;
  };
  return { fromTask: task(from), toTask: task(to) };
}

// Words that call the owner by main's own rule (a line opening with @主人 / @Owner outside code and quotes).
const callsOwner = (text: string) => ownerAskParts(text).some(part => part.token !== null);
const talkOf = (entry: LiveEntry) => { const block = liveBlock(entry); return block?.kind === 'role-talk' ? block : null; };

// A talk's question and, once given, its answer: each said by its side to the other, the answer at its own time (an older record kept only the question's).
function talkSaid(entry: LiveEntry, block: Of<'role-talk'>) {
  const said = [{ part: 'question', at: entry.at, speaker: block.from, to: block.to, text: block.question }];
  if (block.answer !== null) said.push({ part: 'answer', at: block.answeredAt ?? entry.at, speaker: block.to, to: block.from, text: block.answer });
  return said.map(item => ({ ...item, mentionsOwner: entry.mentionsOwner === true && callsOwner(item.text) }));
}

// The talk one run took part in, asking or answering, for its member window: each question and answer one message, in time order. A run is one role, so
// two roles of one seat never share a window's talk.
export function runTalk(entries: Iterable<LiveEntry>, runId: string): TalkMessage[] {
  const all = [...entries], dispatches = all.flatMap(entry => { const block = liveBlock(entry); return block?.kind === 'dispatch' ? [block] : []; });
  return all.flatMap(entry => {
    const block = talkOf(entry);
    if (!block || block.from.runId !== runId && block.to.runId !== runId) return [];
    const { fromTask, toTask } = talkTasks(dispatches, block.from, block.to, entry.at);
    return talkSaid(entry, block).map(({ part, ...said }) => ({ ...said, key: `${block.askId}:${part}`,
      speakerTask: part === 'question' ? fromTask : toTask, toTask: part === 'question' ? toTask : fromTask }));
  }).sort(byTime);
}

// The one part of the roles' talk the room says: words that call the owner, as the speaking role's own message, since the owner is asked to answer them.
function ownerCalls(entry: LiveEntry, block: Of<'role-talk'>): SayItem[] {
  return talkSaid(entry, block).filter(said => said.mentionsOwner).map(said => ({ kind: 'say', key: `${entry.id}:${said.part}`, at: said.at, speaker: said.speaker,
    text: said.text, replyTo: null, to: [], deliveries: [], images: [], imageCount: 0, imagesOmitted: false, mentionsOwner: true }));
}

// The runs that have said something or ended by what the room has of them: none of these still waits to start.
export const begunRuns = (entries: Iterable<LiveEntry>) => new Set([...entries].flatMap(({ speaker, blocks }) => [
  ...speaker.kind === 'agent' && speaker.role !== 'lead' && speaker.runId ? [speaker.runId] : [],
  ...blocks.flatMap(block => block.kind === 'handback' || block.kind === 'run-stop' || block.kind === 'dispatch' && block.endedAt !== null ? [block.runId] : [])]));

// What a role or the owner said in the room in words and pictures: the lead's own words are its conversation's, so is an owner's message the lead got as
// well (withLead, drawn there with every mark), and a record of tool steps alone says nothing. Of the roles' talk only the words calling the owner are said.
function sayItems(entries: readonly LiveEntry[]): SayItem[] {
  const at = new Map(entries.map(entry => [entry.id, entry.at])), begun = begunRuns(entries);
  return entries.flatMap((entry): SayItem[] => {
    const talk = talkOf(entry);
    if (talk) return ownerCalls(entry, talk);
    const text = words(entry), speaker = entry.speaker, groups = entry.blocks.flatMap(block => block.kind === 'images' ? [block] : []);
    const images = groups.flatMap(({ items }) => items.map(item => item.src));
    const imageCount = groups.reduce((sum, { items, count, omitted }) => sum + Math.max(count ?? 0, items.length, omitted ? 1 : 0), 0);
    if (!text && !imageCount || liveBlock(entry) || entry.withLead || speaker.kind === 'system' || speaker.kind === 'agent' && speaker.role === 'lead') return [];
    const replyTo = entry.replyTo ? { ...entry.replyTo, at: at.get(entry.replyTo.entryId) ?? entry.at } : null;
    const to = (entry.targets ?? []).map(seatOf);
    const deliveries = speaker.kind === 'owner' ? (entry.deliveries ?? []).map(({ target, runId, status, reason, expiresAt, blockedBy, receiver, accessNote, resentAs }) =>
      ({ seat: seatOf(target), status, ...(target.runId && seatOf(target) === null ? { runId: target.runId } : isStart(status) && runId && !begun.has(runId) ? { runId } : {}),
        ...(target.runId ? { copy: { runId: target.runId } } : {}), ...(reason && !(isStart(status) && runId && begun.has(runId)) ? { reason } : {}), ...(expiresAt ? { expiresAt } : {}),
        ...(blockedBy ? { blockedBy } : {}), ...(receiver ? { receiver } : {}), ...(accessNote ? { accessNote } : {}), ...(resentAs ? { resentAs } : {}) })) : [];
    return [{ kind: 'say', key: entry.id, at: entry.at, speaker, text, replyTo, to, deliveries, images, imageCount, imagesOmitted: !images.length && imageCount > 0,
      mentionsOwner: speaker.kind === 'agent' && entry.mentionsOwner === true }];
  });
}

// The owner's messages this window sent and still draws as its own bubbles (with their receipts and pictures): the room's copy of one, by the
// message's id, is left out.
export function withoutSent(items: readonly LiveItem[], sent: ReadonlyArray<{ messageId: string }>): LiveItem[] {
  const ids = new Set(sent.map(message => message.messageId));
  return items.filter(item => item.kind !== 'say' || item.speaker.kind !== 'owner' || !ids.has(roomKey(item.key)));
}

// A role that woke an idle colleague to ask it something, by main's own mark on the talk (woke), never by its words.
function wakeItems(entries: readonly LiveEntry[]): WakeItem[] {
  return entries.flatMap(entry => { const talk = talkOf(entry);
    return talk?.woke === true ? [{ kind: 'wake' as const, key: `wake:${talk.askId}`, at: entry.at, from: talk.from, to: talk.to }] : []; });
}

const teamItems = (entries: readonly LiveEntry[]): TeamItem[] => entries.flatMap(entry => { const block = liveBlock(entry);
  return block?.kind === 'team-change' ? [{ kind: 'team' as const, key: entry.id, at: entry.at, change: block }] : []; });

// How a run ended badly as main's workspace says it, with the detail its saved record does not give; null once its call has left the workspace.
export type RunFailure = NonNullable<AgentCall['items'][number]['failure']>;
export function failureIn({ projects }: Workspace, runId: string): RunFailure | null {
  for (const { terminals } of projects) for (const { agentUsage } of terminals) for (const call of agentUsage?.calls ?? []) {
    const item = call.items.find(({ id }) => id === `dispatch:${runId}`);
    if (item) return item.failure ?? null;
  }
  return null;
}

// Every item of a pane, in time order (one with no time last).
export function liveItems(entries: Iterable<LiveEntry>, mine?: ReadonlySet<string>): LiveItem[] {
  const sorted = [...entries].sort(byTime), runs = runItems(sorted, mine);
  return withCurrent([...onePerRole(runs.filter(run => !topicOf(run))), ...discussionItems(runs), ...sayItems(sorted), ...wakeItems(sorted), ...teamItems(sorted)].sort(byTime));
}

// What the Researcher's conversation has of the room, which is the owner's and the Researcher's: the owner's own messages, changes of the team, and of a member only what the owner must see:
// words and reports that call or answer the owner, a run that waits for the owner's word, and one that failed. Any other run the Researcher sent is one line
// (isLone). The rest is in the member's window. A discussion is the Researcher's own.
const needed = (run: RunItem) => run.dispatch?.state === 'failed' || run.dispatch?.state === 'waiting' || !!run.handback && (run.handback.mentionsOwner || run.dispatch?.toOwner === true)
  || !!run.question && (run.question.mentionsOwner || awaitsOwner(run));
export const isLone = (run: RunItem) => run.lead?.seatId === SEAT_OF.researcher && !needed(run);
export function ownerItems(items: readonly LiveItem[]): LiveItem[] {
  const kept = items.flatMap((item): LiveItem[] => item.kind === 'say' ? item.speaker.kind === 'owner' || item.mentionsOwner || item.replyTo ? [item] : []
    : item.kind === 'run' ? [...item.behind ?? [], item].filter(run => needed(run) || isLone(run)).map(({ behind: _, ...run }) => ({ ...run, others: 0, current: false }))
    : item.kind === 'team' ? [item] : item.kind === 'discussion' ? [{ ...item, current: false }] : []);
  return withCurrent(kept.sort(byTime));
}

// The room's items of an earlier segment, which its history draws in their place above the switch line: all but a run still in progress, which
// stays live with its line at work and clock until it ends (standalone: no live view is there to draw it, so it is an item too). ids: the entries they
// come from, which the live items then leave to the history.
export function settledItems(entries: readonly LiveEntry[], standalone = false): { items: LiveItem[]; ids: string[] } {
  const said = entries.filter(entry => liveBlock(entry));
  // A discussion ends as a whole, with its last run.
  const runs = standalone ? [] : runItems(said), busy = new Set(runs.filter(inProgress).flatMap(run => topicOf(run)?.id ?? []));
  const going = new Set(runs.filter(run => inProgress(run) || busy.has(topicOf(run)?.id ?? '')).map(run => run.runId));
  const settled = said.filter(entry => { const block = liveBlock(entry)!; return !('runId' in block) || !going.has(block.runId); });
  return { items: liveItems(settled, ownerRuns(entries)), ids: settled.map(entry => entry.id) };
}
