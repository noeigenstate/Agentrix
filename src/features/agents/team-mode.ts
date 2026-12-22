// Whether a project runs a team (conductor mode), as main's routing says: read once per project for every Agent tab and again when the routing
// changes. Plain Node loads it beside the sidebar's tests: its one import at run time has none of its own.
import { followSeats, type SeatsListener } from './routing-store.ts';

const modes = new Map<string, boolean>(), listeners = new Set<() => void>(), followers = new Map<string, SeatsListener>();

// One listener per project, however many views follow it. A read that fails keeps the mode read last.
function followerOf(projectId: string) {
  if (!followers.has(projectId)) followers.set(projectId, (info, ok) => {
    const conductor = !!info?.conductor;
    if (!ok || modes.get(projectId) === conductor) return;
    modes.set(projectId, conductor);
    listeners.forEach(listener => listener());
  });
  return followers.get(projectId)!;
}

// Follows a project while a view shows it; returns the stop.
export const followTeamMode = (projectId: string) => followSeats(projectId, null, followerOf(projectId));

export const teamMode = (projectId: string) => modes.get(projectId) ?? false;
export function subscribeTeamMode(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
