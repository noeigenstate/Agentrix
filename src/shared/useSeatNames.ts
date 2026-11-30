import { useEffect, useState } from 'react';
import { seatNames, type SeatNames } from './role-steps.ts';

// The project's team as its conversations name speakers and role steps: the role names by seat id, whether conductor mode is on and the
// lead's seat, read from its routing and again when the routing changes. Every view of the project starts from the team read last, and one
// read serves them all. Kept apart from the feed so tests that drive the feed's own hooks never run it.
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

export function useTeam(projectId: string): Team {
  const [team, setTeam] = useState(() => known.get(projectId) ?? none);
  useEffect(() => {
    let active = true;
    const load = () => { void read(projectId).then(found => { if (active && found) setTeam(found); }); };
    setTeam(known.get(projectId) ?? none); load();
    const off = window.agentrix?.onRouting?.(load);
    return () => { active = false; off?.(); };
  }, [projectId]);
  return team;
}

export const useSeatNames = (projectId: string): SeatNames => useTeam(projectId).names;
