import { useEffect, useState } from 'react';
import { seatNames, type SeatNames } from './role-steps.ts';

// The project's team as its conversations name speakers and role steps: the role names by seat id, whether conductor mode is on and the
// lead's seat, read from its routing and again when the routing changes. Every view of the project starts from the team read last, and one
// read serves them all. Every row of a conversation names its speaker with it, so the views share one routing listener: one per row
// reached the IPC channel's listener limit. Kept apart from the feed so tests that drive the feed's own hooks never run it.
export type Team = { names: SeatNames; conductor: boolean; lead: string | null };
const known = new Map<string, Team>();
const none: Team = { names: new Map(), conductor: false, lead: null };

const reading = new Map<string, Promise<Team | null>>();
function read(projectId: string) {
  const api = window.agentrix;
  if (!api?.routingSeats) return Promise.resolve(null);
  if (!reading.has(projectId)) {
    reading.set(projectId, api.routingSeats(projectId, null).then(info => {
      const team = { names: seatNames(info), conductor: !!info?.conductor, lead: info?.lead ?? null };
      known.set(projectId, team); return team;
    }, () => null).finally(() => reading.delete(projectId)));
  }
  return reading.get(projectId)!;
}

// The views of each project, told its team when the routing changes; `stopRouting` ends the one listener they share.
const views = new Map<string, Set<(team: Team) => void>>();
let stopRouting: (() => void) | null = null;
function tell(projectId: string) {
  void read(projectId).then(found => { if (found) views.get(projectId)?.forEach(view => view(found)); });
}

export function useTeam(projectId: string): Team {
  const [team, setTeam] = useState(() => known.get(projectId) ?? none);
  useEffect(() => {
    let active = true;
    const view = (found: Team) => { if (active) setTeam(found); };
    setTeam(known.get(projectId) ?? none);
    if (!views.has(projectId)) views.set(projectId, new Set());
    views.get(projectId)!.add(view);
    stopRouting ??= window.agentrix?.onRouting?.(() => { for (const id of views.keys()) tell(id); }) ?? null;
    void read(projectId).then(found => { if (found) view(found); });
    return () => {
      active = false;
      const own = views.get(projectId);
      own?.delete(view);
      if (own && !own.size) views.delete(projectId);
      if (!views.size) { stopRouting?.(); stopRouting = null; }
    };
  }, [projectId]);
  return team;
}

export const useSeatNames = (projectId: string): SeatNames => useTeam(projectId).names;
