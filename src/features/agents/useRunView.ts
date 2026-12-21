// One run's record for the member window: read once when the window shows it, and again only when main reports a newer revision of this
// very run (run-steps:changed) or the caller's stamp changes (the run ended, or began waiting for the owner). One read is in flight at a time;
// nothing ticks. Nothing is read without a run id, so an idle member or a closed window costs nothing. A read stands for the newest revision
// pushed when it went out, whatever it answers (a record main does not hold reads as null): only a newer push while it is out reads again.
import { useEffect, useState } from 'react';
import type { RemoteRunView, RunView } from '../../shared/types';

export type RunRead = { view: RunView | RemoteRunView | null; loaded: boolean };
const NOTHING: RunRead = { view: null, loaded: false };

export function useRunView(projectId: string, runId: string | null, stamp = ''): RunRead {
  const [read, setRead] = useState<RunRead & { key: string | null }>({ ...NOTHING, key: null });
  const key = runId && JSON.stringify([projectId, runId]);
  useEffect(() => {
    const api = typeof window === 'undefined' ? undefined : window.agentrix;
    if (!key || !runId) return;
    if (typeof api?.runView !== 'function') { setRead({ view: null, loaded: true, key }); return; }
    let active = true, busy = false, have = -1, wanted = -1;
    const load = () => {
      if (busy) return;
      busy = true;
      const covers = wanted;
      const settle = (view: RunRead['view']) => {
        busy = false;
        if (!active) return;
        if (view && 'revision' in view) have = view.revision;
        setRead({ view, loaded: true, key });
        if (wanted > covers) load();
      };
      void api.runView(projectId, runId).then(settle, () => settle(null));
    };
    load();
    const off = api.onRunSteps?.(change => {
      if (!active || change.runId !== runId || change.revision <= Math.max(have, wanted)) return;
      wanted = change.revision;
      load();
    });
    return () => { active = false; off?.(); };
  }, [projectId, runId, key, stamp]);
  return read.key === key && key ? read : NOTHING;
}
