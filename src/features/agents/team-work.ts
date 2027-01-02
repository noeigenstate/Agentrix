// Who of a project's team works on what, who waits for the owner or is stuck, who stands by and who is offline, as the right column lists them. Pure: it reads what main
// published, and the words of a state are the shared ones (src/shared).
import type { Project, ProjectTerminal, SeatsInfo } from '../../shared/types';
import { MARK_WORDS, offlineWords, timeRuns, type MemberPresence } from '../../shared/member-state.ts';
import { summaryShown } from '../../shared/message-notes.ts';
import { POSITION_NAMES, POSITIONS, type Position, type PositionPanes } from '../../shared/position-panes.ts';
import { POSITION_WORDS, positionStates, positionWord, type PositionState } from '../../shared/position-state.ts';
import { callsAtWork, leadWorking } from '../../shared/project-state.ts';
import { knownTime } from '../../shared/time.ts';
import { RESEARCHER } from './routing-seats.ts';
import { leadPresence, leadingRow, roleTitle, type Member, type MemberStatus } from './team-directory.ts';

type Translate = (key: string, values?: Record<string, string | number>) => string;
// held: all it has to do waits until the computer has room for it.
type PersonState = 'working' | 'waiting' | 'bad' | 'held' | 'offline' | 'idle';
// lead: a conversation of its own, and which of two; null for a member. since: when the work it is on began. count: how many tasks it is on.
export type Person = {
  id: string; name: string; lead: Position | 'only' | null; state: PersonState; word: string; title: string; task: string | null; since: number | null; count: number; temporary: boolean;
};
export type TeamWork = { working: Person[]; pressing: Person[]; standby: Person[]; offline: Person[] };

// A state not listed asks something of the owner.
const LEAD_STATES: Partial<Record<PositionState, PersonState>> = { working: 'working', memory: 'held', stuck: 'bad', error: 'bad', unread: 'idle', stopped: 'idle', done: 'idle', idle: 'idle' };
const MEMBER_STATES: Record<MemberStatus, PersonState> = { working: 'working', awaiting: 'waiting', stuck: 'bad', failed: 'bad', resources: 'held', offline: 'offline', idle: 'idle' };
const MEMBER_WORDS: Record<MemberStatus, string> = { working: '正在工作', awaiting: MARK_WORDS.awaiting, stuck: MARK_WORDS.stuck, failed: POSITION_WORDS.error, resources: POSITION_WORDS.memory,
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

/** The leads first: the two positions, each as the row above their conversations says it, or the one lead by its own round (`terminal`: its conversation in use).
 * work and asking: what a lead that waits is asked, as projectState's. */
export function leadPeople({ info, terminal, terminals, panes, work, asking, t }: {
  info: SeatsInfo; terminal: ProjectTerminal; terminals: readonly ProjectTerminal[]; panes: PositionPanes | null; work?: Project['work']; asking?: string; t: Translate;
}): Person[] {
  const said = panes ? positionStates({ kind: 'local', positions: panes, terminals: [...terminals], unread: 0 })!
    : positionStates({ kind: 'local', positions: { researcher: terminal.id, manager: terminal.id }, terminals: [{ ...terminal, agentUsage: null }], unread: 0 })!;
  const own = info.roles.find(({ id }) => id === info.lead), offline = away(leadPresence(info), t, !!panes);
  return (panes ? POSITIONS : ['only'] as const).map(lead => {
    const position = lead === 'only' ? 'manager' : lead, pane = panes ? terminals.find(({ id }) => id === panes[position]) : terminal;
    const name = lead === 'only' ? own ? roleTitle(own, t) : t('总指挥') : t(POSITION_NAMES[lead]), judged = LEAD_STATES[said[position]] ?? 'waiting';
    const state = judged === 'idle' && offline && position === 'manager' ? 'offline' : judged;
    const word = t(state === 'working' ? MEMBER_WORDS.working : state === 'offline' ? MARK_WORDS.offline : state === 'idle' ? POSITION_WORDS.idle
      : positionWord(said[position], { work }, pane, asking));
    return { id: position === 'researcher' ? RESEARCHER : info.lead, name, lead, state, word, title: state === 'offline' ? offline! : word,
      ...(state === 'working' && pane ? leadTask(pane, t) : { task: null, since: null }), count: 1, temporary: false };
  });
}

/** The members, in the team's order; one of no seat of the team only while it has something to do. */
export function memberPeople(members: readonly Member[], { split, t }: { split: boolean; t: Translate }): Person[] {
  return members.filter(({ temporary, active, stuck }) => !temporary || active.length > 0 || stuck).map(member => {
    const { seat, name, status, temporary } = member, item = (status === 'stuck' ? member.stuck?.row : leadingRow(member))?.item, word = t(MEMBER_WORDS[status]);
    return { id: seat, name, lead: null, state: MEMBER_STATES[status], word, title: status === 'offline' ? away(member.presence, t, split) ?? word : word, task: item?.title ?? null,
      since: item && timeRuns(item) ? knownTime(item.startedAt) : null, count: Math.max(1, member.active.length), temporary };
  });
}

/** The parts of the column. */
export function teamWork(people: readonly Person[]): TeamWork {
  const of = (...states: PersonState[]) => people.filter(({ state }) => states.includes(state));
  return { working: of('working'), pressing: of('waiting', 'bad', 'held'), standby: of('idle'), offline: of('offline') };
}
