import { lazy, Suspense, useEffect, useState } from 'react';
import type { SeatsInfo } from '../../shared/types';
import type { SeatsDialog } from './SeatsDialog';
import { t } from '../../shared/i18n';
import { OPEN_SEATS, type SeatsRequest, type SeatsTarget } from '../../shared/routing-command.ts';

// The module loader keeps one load of the dialog's code: an early load, a click's and the lazy mount share it.
const loadDialog = () => import('./SeatsDialog').then(module => ({ default: module.SeatsDialog }));
// Mounted only when the load failed, whose error its own load then tells. The loaded dialog is mounted itself: React holds back what a lazy component
// shows for some 300 ms after its fallback, also when the code is in.
const LazyDialog = lazy(loadDialog);
// The code is loaded ahead in an idle moment this long after the window's start, which has its own work to do first.
const PRELOAD_DELAY = 3000;

type OpenDialog = SeatsTarget & { seat?: string; Dialog: typeof SeatsDialog | typeof LazyDialog; info: SeatsInfo; opener: HTMLElement | null; request: number };

export function SeatsHost({ onError }: { onError: (message: string) => void }) {
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  // Counts the saves told so far while the notice shows, so a second success shows anew for its own full time.
  const [saved, setSaved] = useState(0);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(0), 10000);
    return () => clearTimeout(timer);
  }, [saved]);
  useEffect(() => {
    let idle = 0;
    const timer = setTimeout(() => { if (typeof requestIdleCallback === 'function') idle = requestIdleCallback(() => { loadDialog().catch(() => {}); }); }, PRELOAD_DELAY);
    return () => { clearTimeout(timer); if (idle) cancelIdleCallback(idle); };
  }, []);
  useEffect(() => {
    let request = 0;
    const open = async (event: Event) => {
      const { projectId, terminalId, info, seat } = (event as CustomEvent<SeatsRequest>).detail ?? {};
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const mine = ++request;
      // The dialog's code loads while its data is read.
      const code = loadDialog().then(module => module.default, () => LazyDialog);
      const read = (terminal?: string | null) => window.agentrix?.routingSeats?.(projectId, terminal).catch(() => null);
      let seats = info ?? await read(terminalId), pane = terminalId;
      // The Researcher's own answer holds what it may send alone: the window sets the whole team, which is the project's.
      if (projectId && seats?.positions && seats.lead === seats.positions.researcher) { seats = await read(null); pane = undefined; }
      if (request !== mine) return;
      if (!seats) { onError(t('无法读取模型路由状态')); return; }
      const Dialog = await code;
      if (request === mine) setDialog({ Dialog, projectId, terminalId: pane, seat, info: seats, opener, request: mine });
    };
    window.addEventListener(OPEN_SEATS, open);
    return () => { request++; window.removeEventListener(OPEN_SEATS, open); };
  }, []);

  if (!dialog && !saved) return null;
  return <>
    {dialog && <Suspense fallback={null}><dialog.Dialog key={dialog.request} info={dialog.info} projectId={dialog.projectId}
      terminalId={dialog.terminalId} seat={dialog.seat} onError={onError} onSaved={() => setSaved(count => count + 1)} onClose={() => { setDialog(null); dialog.opener?.focus(); }} /></Suspense>}
    {saved > 0 && <div key={saved} className="notice-toast" role="status">{t('团队设置已保存。')}</div>}
  </>;
}
