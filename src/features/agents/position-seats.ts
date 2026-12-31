// The seats of the two positions in 团队与模型 and the Agent tab. The manager runs on the lead's seat; the Researcher has a seat of its own, which is no member
// of the team: it is in no list of roles, and its settings are the project's roles['research-lead'].
import { POSITIONS, POSITION_NAMES, SEAT_OF, type Position } from '../../../electron/shared/positions.mjs';
import type { RoutingConfig, Seat, SeatId, SeatMap, SeatsInfo, TeamRole } from '../../shared/types';

export const RESEARCHER: SeatId = SEAT_OF.researcher;
const DUTIES: Record<Position, string> = { researcher: '和你谈、排优先级、查资料，把任务和你的原话交给工程经理', manager: '带成员动手：派任务、跟进度、合并结果' };

/** Whether a team's settings ask for two positions: they come and go with conductor mode. */
export const isSplit = (config: RoutingConfig) => !!config.conductor && config.roles[RESEARCHER]?.enabled === true;

/** The lead as the two positions, the Researcher first. */
export const positionRoles = (lead: TeamRole): TeamRole[] => POSITIONS.map(position =>
  ({ ...lead, id: position === 'researcher' ? RESEARCHER : lead.id, name: POSITION_NAMES[position], detail: DUTIES[position] }));

/** What the Researcher runs with no model of its own: the lead's, whose Ultracode it does not take. */
export const followsLead = ({ ultracode: _ultracode, ...seat }: Seat): Seat => seat;

/** A pane's roles with its lead under the name of its position. The Researcher's own answer lists members alone, so its row is added. */
export function namedRoles({ roles, lead, positions }: SeatsInfo): TeamRole[] {
  const position = positions && POSITIONS.find(item => positions[item] === lead), shown = roles.find(role => role.id === lead) ?? roles[0];
  if (!position || !shown) return roles;
  return [{ ...shown, id: lead, kind: 'lead', source: 'builtin', enabled: true, name: POSITION_NAMES[position] }, ...roles.filter(role => role.id !== lead)];
}

/** The leads the dialog shows, and the settings theirs are compared with: a Researcher just switched on starts from what it follows, unchanged. */
export function draftLeads(lead: TeamRole | undefined, split: boolean, saved: SeatMap): { leads: TeamRole[]; baseline: SeatMap } {
  if (!lead || !split) return { leads: lead ? [lead] : [], baseline: saved };
  return { leads: positionRoles(lead), baseline: saved[RESEARCHER] || !saved[lead.id] ? saved : { ...saved, [RESEARCHER]: followsLead(saved[lead.id]) } };
}
