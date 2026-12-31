import { createContext } from 'react';
import type { AgentProvider } from './agent-events';
import type { DiscussionRef, ResourceWait, Result } from './types';
import type { MemberPresence, MemberStuck } from './member-state.ts';
import { onWorkspaceGone } from './workspace-gone.ts';
import { baseSeatId, formatReplicaName, replicaOfSeat } from './role-steps.ts';

export type RoomAgent = AgentProvider;

export type RoomAgentSpeaker = {
  kind: 'agent';
  role: 'lead' | 'role' | 'subagent';
  seatId: string | null;
  seatName: string | null;
  agent: RoomAgent | null;
  model: string | null;
  modelVerified: boolean;
  runId: string | null;
};

export type RoomSpeaker =
  | RoomAgentSpeaker
  | { kind: 'owner' }
  | { kind: 'unconfirmed_input' }
  | { kind: 'system'; source: 'switch' | 'notice' };

export type RoomProvenance = 'owner_ipc' | 'owner_hook' | 'runtime_event' | 'transcript' | 'memory' | 'unconfirmed';

export type RoomImage = {
  status: 'ready';
  src: string;
  generated?: { path: string; prompt: string };
};

export type RoomToolStep = {
  kind: string;
  label: string;
  status: string;
  detail: string;
  output: string;
};

// One check a role ran, as it handed it back: its command, result and note.
export type HandbackCheck = { command: string; status: 'pass' | 'fail' | 'skipped' | 'error' | 'running'; note?: string };
export type RoomBlock =
  | { kind: 'text'; text: string }
  | { kind: 'images'; items: RoomImage[]; omitted?: boolean; count?: number }
  | { kind: 'tool-group'; entries: RoomToolStep[] }
  // discussion: the run is one of several on the same question, drawn as one group.
  | { kind: 'dispatch'; runId: string; seat: string | null; title: string; state: 'running' | 'waiting' | 'done' | 'failed' | 'stopped';
      readOnly: boolean; startedAt: number; endedAt: number | null; speaker?: RoomAgentSpeaker | null; toOwner?: boolean; discussion?: DiscussionRef }
  | { kind: 'role-question'; runId: string; text: string; awaiting: 'owner' | 'lead' }
  // needsApproval and approvalText: how many steps it left to approve and the words of the first one, only when it left any.
  // findings, ran and unverified: the role's own handed-back fields apart from its words. Older records have none of these.
  | { kind: 'handback'; runId: string; summary: string; changedFiles: number; checks: { passed: number; failed: number }; needsDecision: number;
      needsApproval?: number; approvalText?: string; findings?: string[]; ran?: HandbackCheck[]; unverified?: string[] }
  // A run stopped midway hands nothing back: its end is the task's change. changedFiles: what it left in the working tree. by: who stopped it, only when
  // main proved it; next: the run that carries the same task on, only when main proved it.
  | { kind: 'run-stop'; runId: string; seat: string | null; title: string; startedAt: number; endedAt: number | null; changedFiles: number;
      by?: 'lead' | 'owner' | 'connection' | null; next?: { runId: string; title: string } | null }
  // answeredAt: when the answer came (the record keeps the question's time); older records have none.
  | { kind: 'role-talk'; askId: string; from: RoomAgentSpeaker; to: RoomAgentSpeaker; question: string; answer: string | null; answeredAt?: number | null; woke?: true }
  | { kind: 'seam'; reason: 'lead-switch' | 'new-conversation'; from: RoomAgentSpeaker; to: RoomAgentSpeaker }
  | TeamChangeBlock;

// A change the lead made to the project's team (edit_team), kept under one entry id while its state changes. asking: wider access waits for the owner.
// undoable: the owner can still take it back, once.
export type TeamChangeBlock = { kind: 'team-change'; changeId: string; action: 'create' | 'change' | 'enable' | 'disable' | 'remove' | 'split_lead' | 'join_leads' | 'discussion';
  seat: string; name: string; model: string; access: 'read' | 'scoped' | 'all'; state: 'done' | 'asking' | 'undone' | 'declined' | 'failed'; reason?: string; undoable?: boolean };
export type TeamChangeAnswer = 'undo' | 'allow' | 'decline';

export type RoomEntry = {
  id: string;
  roomId: string;
  segmentId: string;
  turnId: string | null;
  at: number | null;
  speaker: RoomSpeaker;
  provenance: RoomProvenance;
  blocks: RoomBlock[];
  targets?: RoomTarget[];
  deliveries?: RoomDelivery[];
  // The conversation an owner's message was said in, by main's own name for it: the same in every segment of it, after a reconnection and once the pane is back in it.
  conversation?: string;
  delivery?: 'failed';
  replyTo?: { entryId: string; excerpt: string };
  // An agent's entry with a paragraph that opens with the owner's @ (@主人 / @Owner): the window marks that paragraph.
  mentionsOwner?: true;
  // An owner's message the lead got as well: the lead's conversation holds it with every mark, so the room keeps it only as the record of the send
  // (its targets, delivery proof and the quote a reply answers) and never draws it a second time: who refused it is said under a quote of it.
  withLead?: true;
  // An owner's message of an earlier segment of the same conversation that somebody refused and was not sent again since, in main's answer to entries()
  // alone: the window says who refused it, under a quote of it, and draws no bubble.
  earlier?: true;
};

export type RoomSegment = {
  id: string;
  agent: RoomAgent;
  providerSessionId: string | null;
  startedAt: number | null;
  endedAt: number | null;
  speaker: RoomAgentSpeaker;
};

export type RoomHistoryPage = {
  activeSegment: RoomSegment | null;
  activeEntries?: RoomEntry[];
  segments: Array<{ segment: RoomSegment; entries: RoomEntry[]; switchAfter: RoomEntry | null }>;
  nextCursor: string | null;
  timelineAvailable: boolean;
};

// What a message box asks main's room for (contract: the room's @ and role-speech agreement): the team it can @, and a message to some of them.
// A runId is the one copy of a member the owner chose. As the window holds main's words, such a target has its seat too, once that is known: it says the name alone.
export type RoomTarget = { seat: string; runId?: string } | { runId: string };
// One seat of the team, the lead first: its name, the model and CLI it runs, and the runs it has going now. billing: an account plan, the API, or the
// allowance of a CLI that is not Claude's.
export type RoomMember = {
  seat: string;
  name: string;
  model: string | null;
  agent: RoomAgent;
  running: Array<{ runId: string; title: string }>;
  lastRunId: string | null;
  billing: 'subscription' | 'api' | Exclude<AgentProvider, 'claude'>;
  // Its one status mark's facts (src/shared/member-state.ts): a run waiting for the owner, a stuck run, its presence; absent is online.
  awaiting?: boolean; stuck?: MemberStuck; presence?: MemberPresence;
  // Its run held until the computer has room for it; it starts by itself. Absent once it starts or ends.
  waitingFor?: ResourceWait;
};
// The roles marked; a message to nobody (or to the lead) goes the box's own way to the lead. withLead: the lead was marked too and got the
// same message its own way; main records the send once as the lead's as well (RoomEntry.withLead). messageId: a lowercase UUID the window gives the message, which
// main then uses as its id in the answer and in every entry it pushes; a malformed or repeated one is refused before anything goes out. resendOf: the
// owner's message this one sends again; main marks the members of it that refused that one (RoomDelivery.resentAs) and ignores an id it does not know.
export type RoomSendInput = { messageId?: string; text: string; images?: string[]; targets: RoomTarget[]; withLead?: true; resendOf?: string };
// queued: in the inbox of a role at work, which may still refuse it (its run ended with the message unread); with blockedBy it waits for that role's file
// changes and main says more, as of waiting. unknown: main cannot tell whether it arrived, and says more only if it learns it later.
export type RoomDeliveryStatus = 'delivered' | 'queued' | 'started' | 'resumed' | 'failed' | 'waiting' | 'withdrawn' | 'unknown';
export type RoomDelivery = {
  target: RoomTarget;
  runId: string | null;
  status: RoomDeliveryStatus;
  // Of one started or resumed: why it is still held until the computer has room for it.
  reason?: string;
  expiresAt?: number;
  blockedBy?: { seat: string; name: string };
  accessNote?: 'scope_required';
  // Main's name of the copy that got it, while several copies of the member worked.
  receiver?: string;
  // The message that sent it to this member again after it refused this one.
  resentAs?: string;
};
// It started the member with the message, or its last conversation again.
export const isStart = (status: RoomDeliveryStatus) => status === 'started' || status === 'resumed';
// What main's word on one member of a message says outright: it has the message (one the owner withdrew, or sent the member again since, is owed to nobody
// either), it refused it, or nobody can tell. One offline, or queued behind another role's file changes, may still go either way (null); queued behind nobody, the message is in the
// inbox of the role at work: it is owed to nobody as long as main says no more, and main may still say that the role refused it.
// A start with a reason is one held until this computer has room: the same holds for it.
export type DeliveryTold = 'taken' | 'queued' | 'refused' | 'unknown';
type DeliveryWord = { status: RoomDeliveryStatus; blockedBy?: unknown; resentAs?: string; reason?: string };
const TOLD: Record<RoomDeliveryStatus, DeliveryTold | null> = { delivered: 'taken', started: 'taken', resumed: 'taken', withdrawn: 'taken', failed: 'refused',
  unknown: 'unknown', waiting: null, queued: null };
export const deliveryTold = ({ status, blockedBy, resentAs, reason }: DeliveryWord): DeliveryTold | null => resentAs ? 'taken'
  : status === 'queued' && blockedBy == null || isStart(status) && reason ? 'queued' : TOLD[status] ?? null;
// The one rule by which a word that comes takes the place of the one before it, on a send's record and on a bubble alike: who has the message has it for good
// (a refusal that comes after is an older word, as the first read's can be); what may still go either way never takes the place of a word said outright, nor
// does queued or unknown (an older word that comes late) that of a refusal. answer: the answer to the call that sent the message; what main's room said
// meanwhile is the later and better word, so the answer only settles what nothing settled yet.
export function takesPlace(told: DeliveryTold | null, before: DeliveryTold | null, answer = false) {
  if (before === 'taken') return told === 'taken' && !answer;
  // Main never queues the same id again after unknown, so even the send's own answer is older.
  if (before === 'unknown' && told === 'queued') return false;
  if (answer) return told !== null && (before === null || before === 'unknown');
  if (told === 'queued' || told === 'unknown') return before !== 'refused';
  return told !== null || before === null;
}
// The words held of a message's members with those that came, each member by itself (same): one the words leave out keeps its own, and one sent again
// since stays so, as main keeps that mark and a word without it is an older one. The same list when nothing changed.
export function mergeWords<T extends DeliveryWord>(held: readonly T[], came: readonly T[], same: (a: T, b: T) => boolean, answer = false): readonly T[] {
  const next = [...held];
  for (const word of came) {
    const at = next.findIndex(other => same(other, word));
    if (at < 0) next.push(word);
    else if ((word.resentAs || !next[at].resentAs) && takesPlace(deliveryTold(word), deliveryTold(next[at]), answer)) next[at] = word;
  }
  return next.length === held.length && next.every((word, index) => word === held[index]) ? held : next;
}

// ── Who a run is ──
// Main names a member by its seat or by a run of it. Whose each run is has one place, here: it is learned wherever the two stand side by side (the room's
// entries, a receipt, the team), and the marks, the receipts, the drafts and whom a message is sent to again all read it here. RUNS_KNOWN tells the window
// that another run has a name, so what was kept by the run alone is merged with its seat's.
const ranBy = new Map<string, string>();
export const RUNS_KNOWN = 'agentrix:runs-known';
export function knowRuns(runs: Iterable<readonly [runId: string | null | undefined, seat: string | null | undefined]>) {
  let learned = false;
  for (const [runId, seat] of runs) {
    const known = runId && ranBy.get(runId);
    // A run heard of by its member alone is told its own number once that is said.
    if (runId && seat && (!known || !replicaOfSeat(known) && replicaOfSeat(seat))) { ranBy.set(runId, seat); learned = true; }
  }
  if (learned) globalThis.window?.dispatchEvent?.(new CustomEvent(RUNS_KNOWN));
}
type TeamRuns = Pick<RoomMember, 'seat'> & { running: ReadonlyArray<{ runId: string; seat?: string }>; lastRunId?: string | null };
export const knowTeam = (team: readonly TeamRuns[]) => knowRuns(team.flatMap(({ seat, running, lastRunId }) =>
  [[lastRunId, seat] as const, ...running.map(run => [run.runId, run.seat ?? seat] as const)]));
export const seatOf = (target: RoomTarget): string | null => (target.runId && ranBy.get(target.runId)) ?? ('seat' in target ? target.seat : null);
// One person by name: the seat, or `run:<id>` for a run nobody knows. A name kept since is read as it is known now (namedNow): by the seat, once the run has one.
export const STRANGER = 'run:';
export const isStranger = (person: string) => person.startsWith(STRANGER);
export const namedNow = (person: string) => isStranger(person) ? ranBy.get(person.slice(STRANGER.length)) ?? person : person;
// Two runs are two people, whatever their names: a copy's number goes to the next task.
export const isPerson = (name: string, person: string) => name === person || !(isStranger(name) && isStranger(person)) && namedNow(name) === namedNow(person);
export const personOf = (target: RoomTarget): string => seatOf(target) ?? STRANGER + ('runId' in target ? target.runId : '');
// A target by what main knows it by: the run where the owner chose a copy, else the seat.
export const wayTo = (target: RoomTarget): string => target.runId ? STRANGER + target.runId : 'seat' in target ? target.seat : STRANGER;
// The same of a receipt as the window keeps it: the run where main names a copy, or where nobody knows the seat.
export const noteWay = ({ seat, runId = '', copy }: { seat?: string | null; runId?: string; copy?: { runId: string } }) => wayTo(copy ?? (seat ? { seat } : { runId }));
export const samePerson = (a: { target: RoomTarget }, b: { target: RoomTarget }) => isPerson(wayTo(a.target), wayTo(b.target));
// A message's members each once, by their seats where they are known: the words on one person's seat and run are one word, and who has it has it.
export const perPerson = (deliveries: readonly RoomDelivery[]): readonly RoomDelivery[] => mergeWords([], deliveries.map(word => {
  const seat = seatOf(word.target); return 'seat' in word.target || !seat ? word : { ...word, target: { seat, runId: word.target.runId } }; }), samePerson);

// Main's newest word on each member of each of the owner's messages to them, by the message's id. Its one place is here, whoever sent the message: what the room
// pushes or answers to a read goes in, and so does the answer to the send (answer), which is as much main's record of who has it and whose its run is. The
// room's entries and the drafts read it here. One with no words is a message main has all the same: another is marked as sent again by it.
const words = new Map<string, Map<string, readonly RoomDelivery[]>>();
export const wordsOn = (terminalId: string, messageId: string) => words.get(terminalId)?.get(messageId);
export function hearWords(terminalId: string, messageId: string, came: readonly RoomDelivery[], answer = false) {
  knowRuns(came.map(({ runId, target }) => [runId, target.runId ? null : seatOf(target)] as const));
  const messages = words.get(terminalId) ?? new Map<string, readonly RoomDelivery[]>();
  const now = mergeWords(perPerson(messages.get(messageId) ?? []), perPerson(came), samePerson, answer);
  words.set(terminalId, messages.set(messageId, now));
  for (const { resentAs } of came) if (resentAs && !messages.has(resentAs)) messages.set(resentAs, []);
  return now;
}

// The run a message to this person went to by main's record of it, where the owner chose one copy: what goes to them again, or is taken back, names it.
export const runOf = (terminalId: string, messageId: string, person: string) =>
  wordsOn(terminalId, messageId)?.find(({ target }) => isPerson(wayTo(target), person))?.target.runId;

// What main's room says, told in the window (the event ROOM_TOLD) the moment it comes, before the room's own items change and whatever view is drawn: main's
// words on the owner's messages to members, by the message's id. What it says of a message of another conversation is never told.
export const ROOM_TOLD = 'agentrix:room-told';
export type RoomTold = { terminalId: string; messages: ReadonlyArray<{ messageId: string; deliveries: readonly RoomDelivery[] }> };
// Whether the owner's message a quote names (its entry's id) is drawn, or may still come with an earlier page: the conversation tells the quotes in it.
export const QuotedMessages = createContext<(entryId: string) => boolean>(() => true);
// The line of a quote a click is for, which holds that id (data-ask): the one clicked, else the first that leads to a message.
export const quoteLine = (target: Element) => target.closest<HTMLElement>('[data-ask]') ?? target.closest('.reply-quote')?.querySelector<HTMLElement>('[data-ask]') ?? null;
// A message of the owner's that cannot go out again by itself, as the room recorded it, told in the window (the event ROOM_RETURNED) for their unsent drafts:
// its pictures are gone, or nobody knows who refused it. text: its words with the notes under them, its quote apart; images: its pictures where this window still
// has them, missing: how many it has not; unread: what to say of a video that lost its own. refused: who refused it (personOf), as the team has them (null: nobody it knows),
// with main's reason.
export const ROOM_RETURNED = 'agentrix:room-returned';
export type RoomReturned = { terminalId: string; messageId: string; text: string; images?: readonly string[]; quote: { who: string; excerpt: string } | null; missing: number; unread?: string;
  refused: ReadonlyArray<{ person: string; member: RoomMember & { copy?: RoomCopy } | null; reason?: string }> };
// A member the team does not list, or cannot be read for, goes by its seat.
export const unlisted = (seat: string): RoomMember => ({ seat, name: seat, model: null, agent: 'claude', running: [], lastRunId: null, billing: 'subscription' });
// One copy of a member the owner chose: runId is whom a message to it goes to, of its member's seat, title its task. Its seat and name (开发 #2) are only shown.
export type RoomCopy = { runId: string; of: string; title: string };
export function copyTarget(team: readonly RoomMember[], { runId, of = '', title = '' }: Pick<RoomCopy, 'runId'> & Partial<RoomCopy>): RoomMember & { copy: RoomCopy } {
  const seat = ranBy.get(runId) ?? of, [head, specialty] = baseSeatId(seat).split('/'), listed = (id: string) => team.find(member => member.seat === id);
  const found = head === 'developer' && listed(specialty) || listed(head), member = found ?? unlisted(head);
  return { ...member, seat, name: found ? formatReplicaName(found.name, replicaOfSeat(seat)) : head, running: [{ runId, title }], lastRunId: runId,
    copy: { runId, of: member.seat, title } };
}
// Whoever goes by a chosen copy's seat and name (a mark, a bubble's member, a receipt) by its run's number as it is known by now; the same one when it says so already.
export function asKnown<T extends { seat?: string | null; name: string; copy?: { runId: string } }>(member: T): T {
  const known = member.copy && ranBy.get(member.copy.runId), before = replicaOfSeat(member.seat);
  // A run heard of by its member alone takes no number back.
  const seat = known && (replicaOfSeat(known) || !before) ? known : member.seat;
  if (!member.copy || !seat) return member;
  const number = formatReplicaName('', before), plain = number && member.name.endsWith(number) ? member.name.slice(0, -number.length) : member.name;
  const name = formatReplicaName(plain, replicaOfSeat(seat));
  return seat === member.seat && name === member.name ? member : { ...member, seat, name };
}

// ── The conversation a terminal is in ──
// Main names it with all it says of the room (nowIn), and each of the owner's messages names its own: one of another conversation is offered, drafted and heard
// nowhere (isCurrent), and is current again once the terminal is back in its own. Where the window learns of another one first (anotherConversation: the new
// session drawn, or main's answer to /new), the terminal is in none until main names it. A switch of the lead goes on with the same conversation.
// conversationIn counts the moves, for what waits for an answer: it keeps the number it began with and does nothing more once that is another.
// CONVERSATION_LEFT tells the window of each the moment it is made: every store then lets go of what it holds of the conversation left.
export const CONVERSATION_LEFT = 'agentrix:conversation-left';
const moves = new Map<string, number>(), current = new Map<string, string | null>();
export const conversationIn = (terminalId: string) => moves.get(terminalId) ?? 0;
// An entry that names none (a main that does not say it) is taken as it comes.
export const isCurrent = (terminalId: string, { speaker, conversation }: Pick<RoomEntry, 'speaker' | 'conversation'>) =>
  speaker.kind !== 'owner' || conversation === undefined || conversation === current.get(terminalId);
function moveOn(terminalId: string, to: string | null) {
  current.set(terminalId, to); words.delete(terminalId);
  moves.set(terminalId, conversationIn(terminalId) + 1);
  globalThis.window?.dispatchEvent?.(new CustomEvent(CONVERSATION_LEFT, { detail: { terminalId } }));
}
export const anotherConversation = (terminalId: string) => moveOn(terminalId, null);
// replaced: what main says takes the place of the whole room, so it is another conversation even where none was named before.
export function nowIn(terminalId: string, conversation: string | null | undefined, replaced = false) {
  const before = current.get(terminalId);
  if (conversation === undefined || conversation === before) return;
  if (before === null || before === undefined && !replaced) current.set(terminalId, conversation); else moveOn(terminalId, conversation);
}
onWorkspaceGone(({ terminalIds }) => { for (const id of terminalIds) { moves.set(id, conversationIn(id) + 1); current.delete(id); words.delete(id); } });
export type RoomSendResult = { messageId: string; deliveries: RoomDelivery[] };
// conversation: the one the pane is in now, null for none. replace: the pane's entries are these alone.
export type RoomEntriesRead = { entries: RoomEntry[]; conversation: string | null };
export type RoomEntriesEvent = RoomEntriesRead & { projectId: string; terminalId: string; replace?: boolean };

export type RoomHistoryApi = {
  history(
    projectId: string,
    terminalId: string,
    cursor?: string | null,
    limit?: number,
  ): Promise<Result<RoomHistoryPage>>;
  members(projectId: string, terminalId: string): Promise<Result<RoomMember[]>>;
  send(projectId: string, terminalId: string, input: RoomSendInput): Promise<Result<RoomSendResult>>;
  withdraw(projectId: string, terminalId: string, messageId: string, target: RoomTarget): Promise<Result<void>>;
  stopAndResume(projectId: string, terminalId: string, runId: string): Promise<Result<void>>;
  entries(projectId: string, terminalId: string): Promise<Result<RoomEntriesRead>>;
  onEntries(callback: (event: RoomEntriesEvent) => void): () => void;
};
// The part of the room a message box uses.
export type RoomTalkApi = Pick<RoomHistoryApi, 'send' | 'members'>;
