import { useEffect, useRef, useState } from 'react';
import type { GitStatus } from '../../shared/types';

// Whether two reads of the status say the same. Every field but the files' list is a plain value, and so is every field of a file.
function sameStatus(a: GitStatus | null, b: GitStatus) {
  const same = <T extends object>(left: T, right: T) => (Object.keys(right) as (keyof T)[]).every(key => key === 'files' || left[key] === right[key]);
  return !!a && same(a, b) && a.files.length === b.files.length && a.files.every((file, at) => same(file, b.files[at]));
}

export function useGitStatus(projectId: string, enabled: boolean, revision: number) {
  // What was read, with the project it is of: another project's is never returned, not even in the render that switches.
  const [held, setHeld] = useState<{ projectId: string; status: GitStatus | null; error: string }>({ projectId, status: null, error: '' });
  const [loading, setLoading] = useState(false);
  const refreshRef = useRef<((force?: boolean) => void) | null>(null), askedRevision = useRef(revision);
  useEffect(() => {
    if (!enabled) return;
    let active = true, running = false, queued = false, forceQueued = false, retryAt = 0;
    const refresh = async (force = false) => {
      if (!active || !force && Date.now() < retryAt) return;
      if (running) { queued = true; forceQueued ||= force; return; }
      running = true; setLoading(true);
      const started = Date.now();
      try {
        const result = await window.agentrix.gitStatus(projectId);
        if (!active) return;
        if (!result.ok) throw new Error(result.error);
        // The explorer asks again every few seconds. Where reading the status is slow (a large repository,
        // a remote host), automatic refreshes rest ten times as long as it took; the refresh button still acts at once.
        const took = Date.now() - started;
        // A poll that found nothing new keeps the object held, so nothing worked out from it is worked out again.
        setHeld(held => held.projectId === projectId && sameStatus(held.status, result.value) ? held.error ? { ...held, error: '' } : held : { projectId, status: result.value, error: '' });
        retryAt = took > 300 ? Date.now() + Math.min(60000, took * 10) : 0;
      } catch (error) {
        // The status read before stays, with the failure beside it.
        if (active) {
          retryAt = Date.now() + 15000;
          setHeld(held => ({ projectId, status: held.projectId === projectId ? held.status : null, error: String(error instanceof Error ? error.message : error) }));
        }
      }
      finally { running = false; if (active) { setLoading(false); if (queued) { const force = forceQueued; queued = false; forceQueued = false; void refresh(force); } } }
    };
    refreshRef.current = force => { void refresh(force); };
    askedRevision.current = revision;
    void refresh();
    return () => { active = false; refreshRef.current = null; setLoading(false); };
  }, [projectId, enabled]);
  // The effect above already asked at the revision it began with.
  useEffect(() => {
    if (askedRevision.current === revision) return;
    askedRevision.current = revision;
    refreshRef.current?.();
  }, [revision]);
  const current = held.projectId === projectId;
  return { status: current ? held.status : null, error: current ? held.error : '', loading, refresh: () => refreshRef.current?.(true) };
}
