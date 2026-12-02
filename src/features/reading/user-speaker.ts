import type { ConversationSender } from '../../shared/types';
import { speakerOf } from '../../shared/speaker.ts';
import { roleName } from '../../shared/role-steps.ts';
import type { Team } from '../../shared/useSeatNames.ts';

type Translate = Parameters<typeof roleName>[2];

// The lead's name speaks for the main conversation and for a planner's brief in conductor mode; outside it the model's own name does.
export const leadName = (team: Team, t: Translate) => team.conductor ? roleName(team.names, team.lead ?? undefined, t) ?? t('总指挥') : null;
// The team's names, which the marks after the lead's at the start of an owner's message name ("@总指挥 @测试 …": one message to both).
export const memberNames = (team: Team, t: Translate) => team.conductor ? [...team.names.keys()].flatMap(seat => roleName(team.names, seat, t) ?? []) : [];

// Who sent a message on the user side, from main's sender metadata: the owner (also when main names none), Agentrix's own notice, or a planner,
// named by its role and model when main identified it and neutrally when it did not. Message text never decides it.
export function userSpeaker(sender: ConversationSender | undefined, lead: string | null, t: Translate) {
  if (sender?.kind === 'system') return { kind: 'system' as const, who: 'Agentrix', detail: null };
  if (sender?.kind !== 'planner') return { kind: 'owner' as const, who: t('你'), detail: null };
  const planned = sender.agent && sender.model ? speakerOf(lead, sender.model, '') : null;
  return { kind: 'planner' as const, who: planned?.name ?? t('主模型'), detail: planned?.detail ?? null, agent: planned ? sender.agent : null, model: sender.model };
}
