import { Info, X } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { IconButton } from '../../shared/IconButton';
import { t } from '../../shared/i18n';
import { keepUnchanged } from '../../shared/keep-unchanged.ts';
import type { SystemLoad } from '../../shared/types';
import './system-load-notice.css';

// High usage with nothing waiting is told only once it has lasted this long.
const LOAD_DELAY = 10000;

// Read here, not from a prop: a new number then draws this notice alone.
function useSystemLoad() {
  const [load, setLoad] = useState<SystemLoad | null>(null);
  useEffect(() => {
    const api = window.agentrix;
    if (!api) return;
    let heard = false, held: SystemLoad | null = null;
    // Only a change is handed on: React keeps every update until the notice is drawn again, which may never be.
    const take = (next: SystemLoad | null | undefined) => {
      heard = true;
      const kept = keepUnchanged(held, next ?? null);
      if (kept !== held) setLoad(held = kept);
    };
    const off = api.onState(state => take(state.systemLoad));
    // An answer that comes after a push is older than what the push said.
    void api.getState().then(result => { if (!heard && result.ok) take(result.value?.systemLoad); }, () => {});
    return () => { heard = true; off(); };
  }, []);
  return load;
}

// Rounded down: 9.7 % must not read as the 10 % that is kept free.
function loadWords({ reason, freePercent, waiting }: SystemLoad) {
  const percent = Math.floor(freePercent);
  const usage = reason === 'memory' ? t('系统占用过高（内存剩余 {percent}%）', { percent }) : t('系统占用过高（处理器剩余 {percent}%）', { percent });
  const who = [
    waiting.roles > 0 && t('{count} 个角色', { count: waiting.roles }),
    waiting.conversations > 0 && t('{count} 个对话', { count: waiting.conversations }),
  ].filter(Boolean).join(t('、'));
  return who ? t('{usage}，{who}正在等待，资源够了会自动开始。', { usage, who }) : usage;
}

export function SystemLoadNotice() {
  const load = useSystemLoad(), high = !!load;
  const waiting = !!load && Object.values(load.waiting).some(count => count > 0);
  const [lasted, setLasted] = useState(false), [closed, setClosed] = useState(false);
  useEffect(() => {
    if (!high) return;
    const timer = setTimeout(() => setLasted(true), LOAD_DELAY);
    return () => { clearTimeout(timer); setLasted(false); };
  }, [high]);
  // Closed holds until a new wait starts.
  useEffect(() => { if (waiting) setClosed(false); }, [waiting]);
  const shown = !closed && (waiting || (high && lasted));
  const spoken = !shown ? '' : waiting ? t('系统占用过高，有任务正在等待，资源够了会自动开始。') : t('系统占用过高');
  return <>
    {/* Always there and without numbers, so a screen reader says it once as the notice appears, not at every change. */}
    <p className="system-load-spoken" role="status">{spoken}</p>
    {shown && load && <div className="notice-toast system-load-notice"><Info size={18} />
      <span>{loadWords(load)}</span>
      <IconButton label={t('关闭提示')} onClick={() => setClosed(true)}><X size={16} /></IconButton>
    </div>}
  </>;
}
