import { useEffect, useState } from 'react';
import { seatNames, type SeatNames } from './role-steps.ts';

// The project's role names by seat id, read from its routing and again when the routing changes. Only a role step calls it, so a
// conversation without one reads nothing; every view of the project starts from the names read last, and one read serves them all.
// Kept apart from the feed so tests that drive the feed's own hooks never run it.
const known = new Map<string, SeatNames>();
const none: SeatNames = new Map();

const reading = new Map<string, Promise<SeatNames | null>>();
function read(projectId: string) {
  const api = window.agentrix;
  if (!api?.routingSeats) return Promise.resolve(null);
  if (!reading.has(projectId)) {
    reading.set(projectId, api.routingSeats(projectId, null).then(info => { const names = seatNames(info); known.set(projectId, names); return names; }, () => null)
      .finally(() => reading.delete(projectId)));
  }
  return reading.get(projectId)!;
}

export function useSeatNames(projectId: string): SeatNames {
  const [names, setNames] = useState(() => known.get(projectId) ?? none);
  useEffect(() => {
    let active = true;
    const load = () => { void read(projectId).then(found => { if (active && found) setNames(found); }); };
    setNames(known.get(projectId) ?? none); load();
    const off = window.agentrix?.onRouting?.(load);
    return () => { active = false; off?.(); };
  }, [projectId]);
  return names;
}
