import { useEffect, useState } from 'react';
import { seatNames, type SeatNames } from './role-steps.ts';
import { followSeats, type SeatsListener } from './routing-store.ts';
import { POSITION_NAMES, POSITIONS, SEAT_OF } from '../../electron/shared/positions.mjs';
import { isResearcher } from './position-panes.ts';
import type { SeatsInfo } from './types';

// The project's team as its conversations name speakers and role steps: the role names by seat id, whether conductor mode is on and the
// lead's seat, read from its routing and again when the routing changes. Every row of a conversation names its speaker with it, so a project's
// rows follow the shared team read (routing-store.ts) as one: a row that comes later starts from the team read last and asks for nothing. Kept
// apart from the feed so tests that drive the feed's own hooks never run it.
// split: its lead is two positions, and lead the one of them whose conversation is named.
export type Team = { names: SeatNames; conductor: boolean; lead: string | null; split?: true };
const known = new Map<string, Team>();
const none: Team = { names: new Map(), conductor: false, lead: null };

// With the lead split into two positions both go by their positions' names, and the lead of a conversation is the manager but in the Researcher's own.
function named(info: SeatsInfo | null): Team {
  const names = seatNames(info), conductor = !!info?.conductor, lead = info?.lead ?? null;
  if (!info?.positions) return { names, conductor, lead };
  return { names: new Map([...names, ...POSITIONS.map(position => [SEAT_OF[position], { name: POSITION_NAMES[position], custom: false }] as const)]), conductor: true, lead: SEAT_OF.manager,
    split: true };
}
const researchers = new WeakMap<Team, Team>();
function researcherOf(team: Team) {
  const known = researchers.get(team) ?? { ...team, lead: SEAT_OF.researcher };
  researchers.set(team, known);
  return known;
}

// The team an answer names. One that names the same stays the same object, so no row draws again for it.
const textOf = (team: Team) => JSON.stringify([[...team.names], team.conductor, team.lead]);
function teamOf(projectId: string, info: SeatsInfo | null) {
  const team = named(info), last = known.get(projectId);
  if (last && textOf(last) === textOf(team)) return last;
  known.set(projectId, team);
  return team;
}

// The views of each project and the one listener they share. A read that fails keeps the team shown; the next view to come asks again.
type Follow = { views: Set<(team: Team) => void>; listener: SeatsListener; failed: boolean; stop: () => void };
const follows = new Map<string, Follow>();
function follow(projectId: string) {
  const own: Follow = { views: new Set(), failed: false, stop: () => {}, listener: (info, ok) => {
    own.failed = !ok;
    if (!ok) return;
    const team = teamOf(projectId, info);
    own.views.forEach(view => view(team));
  } };
  follows.set(projectId, own);
  own.stop = followSeats(projectId, null, own.listener);
  return own;
}

// terminalId: the pane whose conversation is named, where it can be the Researcher's.
export function useTeam(projectId: string, terminalId?: string): Team {
  const [team, setTeam] = useState(() => known.get(projectId) ?? none);
  useEffect(() => {
    const own = follows.get(projectId) ?? follow(projectId), view = (found: Team) => setTeam(found);
    own.views.add(view);
    if (own.failed) {
      // Followed again before the old follow ends: the store then asks anew and keeps the entry.
      const stop = own.stop;
      own.failed = false;
      own.stop = followSeats(projectId, null, own.listener);
      stop();
    }
    setTeam(known.get(projectId) ?? none);
    return () => {
      own.views.delete(view);
      if (!own.views.size) { own.stop(); follows.delete(projectId); }
    };
  }, [projectId]);
  return isResearcher(projectId, terminalId) ? researcherOf(team) : team;
}

export const useSeatNames = (projectId: string): SeatNames => useTeam(projectId).names;
