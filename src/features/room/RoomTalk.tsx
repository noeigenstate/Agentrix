// The roles' talk as the member window draws it: each question and answer one ordinary chat message under the name of the role who said it, its words
// opening with "@对方", marked as a message's @ is in the conversation. When a seat had several roles at work, each side is named with its task's
// short name ("后端（原生会话）"), the full title in its tooltip. The talk's entries come from the room (useRunTalk); nothing here writes or notifies.
import type { RoomAgentSpeaker } from '../../shared/room-types';
import { t } from '../../shared/i18n';
import { roleName } from '../../shared/role-steps.ts';
import { useTeam } from '../../shared/useSeatNames.ts';
import { Markdown } from '../reading/feed-parts';
import { plainNames, withoutMark } from '../reading/member-names.ts';
import { memberNames } from '../reading/user-speaker.ts';
import type { TalkMessage } from './room-live';
import './room-talk.css';

export { useRunTalk } from './useRoomLive';
export { ReportWords } from './ReportWords';
export type { TalkMessage } from './room-live';

type Team = ReturnType<typeof useTeam>;
// A role by its seat's name in the team, else the name main recorded (already numbered for replicas), else its seat.
export const nameOf = (team: Team, seat: string | null | undefined, speaker?: RoomAgentSpeaker | null) =>
  roleName(team.names, seat ?? speaker?.seatId ?? undefined, t) ?? speaker?.seatName ?? seat ?? t('角色');

// The team's names as its words are read by (member-names.ts), once for all the items of a team.
const read = new WeakMap<Team, { members: ReturnType<typeof memberNames>; names: ReturnType<typeof plainNames> }>();
export function wordsOf(team: Team) {
  let known = read.get(team);
  if (!known) { const members = memberNames(team, t); read.set(team, known = { members, names: plainNames(members) }); }
  return known;
}

// A task's short name: its title up to the first pause (原生会话：意外断开后… → 原生会话), at most 12 characters.
const TASK_CUT = /[：:，,；;。（(]/;
function shortTask(title: string) {
  const head = title.trim().split(TASK_CUT)[0].trim(), name = [...head.length >= 2 ? head : title.trim()];
  return name.length > 12 ? `${name.slice(0, 12).join('')}…` : name.join('');
}
// A side by its seat, and by its task when several roles of the seat were at work.
const sideName = (seat: string, task: string | null, short: boolean) => task ? t('{seat}（{task}）', { seat, task: short ? shortTask(task) : task }) : seat;

export function RoomTalkMessage({ message, projectId }: { message: TalkMessage; projectId: string }) {
  const team = useTeam(projectId), speaker = nameOf(team, message.speaker.seatId, message.speaker), to = nameOf(team, message.to.seatId, message.to);
  const at = message.at ? new Date(message.at) : null, { members, names } = wordsOf(team), toName = sideName(to, message.toTask, true);
  const words = withoutMark(message.text, [toName, to], members);
  return <div className="room-talk-message" data-room-entry={`talk:${message.key}`}>
    <div className="room-talk-message-head">
      <b title={message.speakerTask ? sideName(speaker, message.speakerTask, false) : undefined}>{sideName(speaker, message.speakerTask, true)}</b>
      {at && <time dateTime={at.toISOString()}>{at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</time>}
    </div>
    <div className="room-talk-message-body"><Markdown text={names?.(words, false) ?? words} ownerAsk={message.mentionsOwner} names={names} to={toName} cards={false} /></div>
  </div>;
}
