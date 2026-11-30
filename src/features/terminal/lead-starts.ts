// How the orchestrator's last starts in each pane ended. It lives outside the start screen, which mounts afresh each time a CLI
// that exits right after it starts (not signed in, for one) hands the pane back to it; held there, it would start it again forever.
const QUICK_MS = 30_000, LIMIT = 2;
const runs = new Map<string, { at: number; ends: number; counted: boolean }>();

export function noteLeadStarted(terminalId: string, now = Date.now()) {
  runs.set(terminalId, { at: now, ends: runs.get(terminalId)?.ends ?? 0, counted: false });
}

// Asked as the start screen comes back to a pane: true once its last LIMIT starts each ended within QUICK_MS of starting.
export function leadKeepsExiting(terminalId: string, now = Date.now()) {
  const run = runs.get(terminalId);
  if (!run) return false;
  if (!run.counted) Object.assign(run, { counted: true, ends: now - run.at < QUICK_MS ? run.ends + 1 : 0 });
  return run.ends >= LIMIT;
}

export const forgetLeadStarts = (terminalId: string) => { runs.delete(terminalId); };
