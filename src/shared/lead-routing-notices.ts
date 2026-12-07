import type { AgentProvider } from './agent-events';
import type { SeatsInfo } from './types';

type LeadRouting = Pick<SeatsInfo, 'conductor' | 'leadAgent' | 'leads'>;

// A running lead takes the orchestrator seat only when the seat is its own CLI's; otherwise the seat moved to another CLI.
export function routedLead(seats: LeadRouting | null | undefined, agent: AgentProvider) {
  if (!seats?.conductor) return { seat: null, moved: null };
  const owner = seats.leadAgent ?? agent;
  if (owner === agent) return { seat: seats.leads?.[agent] ?? null, moved: null };
  return { seat: null, moved: { agent: owner, seat: seats.leads?.[owner] ?? null } };
}
