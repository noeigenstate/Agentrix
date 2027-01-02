// Who of a project's team works on what, who waits for the owner or is stuck, who stands by and who is offline, as the right column lists them. Pure: it reads what main
// published, and the words of a state are the shared ones (src/shared).
import type { Project, ProjectTerminal, SeatsInfo } from '../../shared/types';
import { agentIdForLabel } from '../../shared/agent-label.ts';
import { MARK_WORDS, offlineWords, timeRuns, type MemberPresence } from '../../shared/member-state.ts';
import { excerptShown, summaryShown } from '../../shared/message-notes.ts';
import { ownerAskParts } from '../../shared/owner-mention.ts';
import { POSITION_NAMES, POSITIONS, type Position, type PositionPanes } from '../../shared/position-panes.ts';
import { managerState, POSITION_WORDS, positionStates, positionWord, stateOf, type PositionState } from '../../shared/position-state.ts';
import { callsAtWork, leadWorking } from '../../shared/project-state.ts';
import { knownTime } from '../../shared/time.ts';
import { holdsRound } from '../../shared/wait-words.ts';
import { plainWords } from '../manager-work/work-list.ts';
import type { NativeEntry } from '../native-session/native-store.ts';
import { leadInUse } from '../terminal/terminal-visibility.ts';
import { leftOpenStep, openStepWord, runIdOf, STATE_WORDS } from './member-window.ts';
import { RESEARCHER } from './routing-seats.ts';
import { leadPresence, leadingRow, roleTitle, type Member, type MemberStatus } from './team-directory.ts';

type Translate = (key: string, values?: Record<string, string | number>) => string;
// held: all it has to do waits until the computer has room for it.
type PersonState = 'working' | 'waiting' | 'bad' | 'held' | 'offline' | 'idle';
// lead: a conversation of its own, and which of two; null for a member. since: when the work it is on began. count: how many tasks it is on.
// terminal: a lead's conversation; place: its name, of one beside the lead in use. agent and model: whose mark it wears. run: the run its row at work tells of.
// task: what it works on, or what it asks. busy: a task of it runs, whatever else presses; failed: the word for one that failed beside that.
// unread: it ended a task the owner has not looked at yet; handed: the line that says so, of one that is on no other.
export type Person = {
  id: string; name: string; lead: Position | 'only' | null; terminal: string | null; place: string | null; agent: string | null; model: string | null; state: PersonState; word: string; title: string;
  task: string | null; since: number | null; run: string | null; count: number; temporary: boolean; busy: boolean; failed: string | null; unread: boolean; handed: string | null;
};
export type TeamWork = { working: Person[]; pressing: Person[]; standby: Person[]; offline: Person[] };

// A state not listed asks something of the owner.
const LEAD_STATES: Partial<Record<PositionState, PersonState>> = { working: 'working', memory: 'held', stuck: 'bad', error: 'bad', unread: 'idle', stopped: 'idle', done: 'idle', idle: 'idle' };
const MEMBER_STATES: Record<MemberStatus, PersonState> = { working: 'working', awaiting: 'waiting', stuck: 'bad', failed: 'bad', resources: 'held', offline: 'offline', idle: 'idle' };
const MEMBER_WORDS: Record<MemberStatus, string> = { working: '正在工作', awaiting: MARK_WORDS.awaiting, stuck: MARK_WORDS.stuck, failed: STATE_WORDS.failed, resources: POSITION_WORDS.memory,
  offline: MARK_WORDS.offline, idle: POSITION_WORDS.idle };

// What a lead works on and since when: its own round, or, where that is over, the members it waits for.
function leadTask(terminal: ProjectTerminal, t: Translate) {
  if (!leadWorking(terminal)) {
    const starts = callsAtWork([terminal]).filter(timeRuns).flatMap(({ startedAt }) => knownTime(startedAt) ?? []);
    return { task: null, since: starts.length ? Math.min(...starts) : null };
  }
  const result = terminal.mainTurn?.background, prompt = (terminal.prompts ?? []).find(({ state }) => state === 'working');
  if (result) return { task: t('处理后台结果：{summary}', { summary: summaryShown(result.summary, t) }), since: knownTime(result.at) };
  return { task: prompt ? summaryShown(prompt.summary, t) : null, since: knownTime(prompt?.at) };
}

const away = (presence: MemberPresence | null | undefined, t: Translate, split: boolean) => presence?.state === 'offline' ? offlineWords(presence, t, split) : null;

/** The lead the column speaks of: never the owner's own terminal, with which in use it is the one of before (last), as on the left (AgentSidebar.tsx). */
export const leadOf = (terminal: ProjectTerminal, terminals: readonly ProjectTerminal[], last: string | null) => leadInUse([...terminals], terminal.id, last) ?? terminal;

/** What the newest open request of each conversation asks, by terminal and as one text: its question, or what it is to be allowed. */
export const requestWords = (terminals: readonly ProjectTerminal[], sessions: ReadonlyMap<string, Pick<NativeEntry, 'model'>>, t: Translate) =>
  JSON.stringify(Object.fromEntries(terminals.flatMap(({ id }) => {
    const request = sessions.get(id)?.model.requests.at(-1);
    if (!request) return [];
    const question = request.questions[0]?.question;
    return [[id, typeof question === 'string' && question ? question : [request.title && t(request.title), /^.*/.exec(request.preview.trim())![0]].filter(Boolean).join(' · ')]];
  })));

// What a lead that waits asks: a request holds its round, so it comes before a message that calls the owner, of which the words after the @ are said.
function askedOf(pane: ProjectTerminal, asked: string, t: Translate): string | null {
  if (holdsRound(pane)) return JSON.parse(asked)[pane.id] || pane.needsInput || null;
  const parts = ownerAskParts(excerptShown(pane.awaitingDecision?.excerpt ?? '', t));
  return plainWords((parts.find(({ token }) => token) ?? parts[0]).text) || null;
}

// A lead is told by its own work and by members that run: what else there is of a member stands on that member's row.
const withRunning = (terminal: ProjectTerminal): ProjectTerminal => ({ ...terminal, agentUsage: terminal.agentUsage
  && { ...terminal.agentUsage, calls: terminal.agentUsage.calls?.map(call => ({ ...call, items: call.items.filter(timeRuns) })) } });
const alone = (terminal: ProjectTerminal) => stateOf({ ...terminal, agentUsage: null }, false);
function saidOf(panes: PositionPanes, terminals: readonly ProjectTerminal[], work: Project['work']) {
  const project = { kind: 'local' as const, positions: panes, terminals: terminals.map(withRunning), unread: 0, work };
  const said = { ...positionStates(project)!, manager: managerState(project)! };
  // Held itself, it is not at work because its members are.
  const held = (position: Position) => said[position] === 'working' && terminals.some(({ id, waitingFor }) => id === panes[position] && waitingFor);
  return Object.fromEntries(POSITIONS.map(position => [position, held(position) ? 'memory' : said[position]])) as Record<Position, PositionState>;
}

/** The leads first: the two positions, or the one lead by its own round (`terminal`: its conversation in use), then every other conversation that waits for the owner; the owner's own
 * terminal is none. work and asking: as projectState's; asked: requestWords. */
export function leadPeople({ info, terminal, terminals, panes, work, asking, asked = '{}', t }: {
  info: SeatsInfo; terminal: ProjectTerminal; terminals: readonly ProjectTerminal[]; panes: PositionPanes | null; work?: Project['work']; asking?: string;
  asked?: string; t: Translate;
}): Person[] {
  const own = info.roles.find(({ id }) => id === info.lead), offline = away(leadPresence(info), t, !!panes), title = own ? roleTitle(own, t) : t('总指挥');
  const person = (who: Pick<Person, 'id' | 'name' | 'lead'> & { place?: string }, pane: ProjectTerminal | undefined, said: PositionState): Person => {
    const judged = LEAD_STATES[said] ?? 'waiting', state = judged === 'idle' && offline && who.lead !== 'researcher' ? 'offline' : judged;
    const word = t(state === 'working' ? MEMBER_WORDS.working : state === 'offline' ? MARK_WORDS.offline : state === 'idle' && said !== 'stopped' ? POSITION_WORDS.idle
      : positionWord(said, { work }, pane, asking));
    return { place: null, ...who, terminal: pane?.id ?? null, agent: pane?.agent ?? null, model: pane?.agentUsage?.model ?? null, state, word, title: state === 'offline' ? offline! : word,
      ...(state === 'working' && pane ? leadTask(pane, t) : { task: state === 'waiting' && pane ? askedOf(pane, asked, t) : null, since: null }),
      run: null, count: 1, temporary: false, busy: state === 'working', failed: null, unread: false, handed: null };
  };
  const said = panes && saidOf(panes, terminals, work), inUse = panes ? [panes.researcher, panes.manager] : [terminal.id];
  const leads = panes ? POSITIONS.map(lead =>
    person({ id: lead === 'researcher' ? RESEARCHER : info.lead, name: t(POSITION_NAMES[lead]), lead }, terminals.find(({ id }) => id === panes[lead]), said![lead]))
    : [person({ id: info.lead, name: title, lead: 'only' }, terminal, alone(terminal))];
  const others = terminals.filter(pane => !pane.ownerShell && !inUse.includes(pane.id) && alone(pane) === 'decide');
  return [...leads, ...others.map(pane => person({ id: `${info.lead}:${pane.id}`, lead: 'only', ...(panes ? { name: pane.title } : { name: title, place: pane.title }) }, pane, 'decide'))];
}

// The words of the member's card on the left (TeamDirectory.tsx, memberPreview). At rest with a failure it has one that was asked for: another is its state.
function handedLine({ status, unread, finished }: Member, t: Translate) {
  if (!unread || !finished || status !== 'idle' && status !== 'offline') return null;
  const { title, failure } = finished.item;
  return failure ? `${t(STATE_WORDS.stopped)} · ${title}` : t('已交回：{title}', { title });
}

// On nothing else, and handed back with a step to approve that the owner has not looked at: it waits, as its card on the left says.
const leftOpen = ({ status, unread, finished }: Member) => (status === 'idle' || status === 'offline') && unread && leftOpenStep(finished?.item);
// The tasks of a member with a failed one that run all the same: it is at work.
const goesOn = ({ status, active }: Member) => status === 'failed' ? active.filter(({ item }) => timeRuns(item) && !item.failure) : [];
function rowOf(member: Member) {
  if (member.status === 'stuck') return member.stuck?.row ?? null;
  if (leftOpen(member)) return member.finished;
  const active = goesOn(member);
  return leadingRow(active.length ? { ...member, active, failed: undefined, unread: false } : member);
}

// Those waiting for the owner first, the rest as the team lists them: read or not, one keeps its place.
const asks = (member: Member) => member.status === 'awaiting' || leftOpen(member);
const inPlace = (a: Member, b: Member) => Number(a.temporary) - Number(b.temporary) || Number(asks(b)) - Number(asks(a)) || a.order - b.order;

/** The members, in the team's order; one of no seat of the team only while it has something to do or to be read. */
export function memberPeople(members: readonly Member[], { split, t }: { split: boolean; t: Translate }): Person[] {
  return members.filter(({ temporary, status, unread }) => !temporary || status !== 'idle' || unread).sort(inPlace).map(member => {
    const { seat, name, temporary, unread, active } = member, open = leftOpen(member), besides = goesOn(member).length > 0, row = rowOf(member), item = row?.item;
    const status: MemberStatus = open ? 'awaiting' : besides ? 'working' : member.status, word = t(MEMBER_WORDS[status]);
    return { id: seat, name, lead: null, terminal: null, place: null, agent: row && agentIdForLabel(row.call.agent) || null, model: row && !row.call.modelUnconfirmed ? row.call.model : null,
      state: MEMBER_STATES[status], word, title: status === 'offline' ? away(member.presence, t, split) ?? word : word,
      task: item ? open ? `${openStepWord(t)} · ${item.title}` : item.title : null, since: item && timeRuns(item) ? knownTime(item.startedAt) : null,
      run: status === 'working' && row ? runIdOf(row) : null, count: Math.max(1, active.length), temporary, busy: active.some(one => timeRuns(one.item)),
      failed: besides ? t(MEMBER_WORDS.failed) : null, unread, handed: open ? null : handedLine(member, t) };
  });
}

/** The parts of the column. */
export function teamWork(people: readonly Person[]): TeamWork {
  const of = (...states: PersonState[]) => people.filter(({ state }) => states.includes(state));
  return { working: of('working'), pressing: of('waiting', 'bad', 'held'), standby: of('idle'), offline: of('offline') };
}
