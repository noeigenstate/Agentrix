import { lazy, Suspense, useEffect, useState } from 'react';
import type { SeatsInfo } from '../../shared/types';
import { OPEN_SEATS, type SeatsRequest, type SeatsTarget } from '../../shared/routing-command.ts';
import { useScreenValue, type Screen } from '../terminal/terminal-screen.ts';
import type { LeadScreen } from './SeatsDialog';

// The module loader keeps one load of the dialog's code: an early load and the lazy mount share it.
const loadDialog = () => import('./SeatsDialog').then(module => ({ default: module.SeatsDialog }));
const SeatsDialog = lazy(loadDialog);

type OpenDialog = SeatsTarget & { info: SeatsInfo; opener: HTMLElement | null; request: number };

export function SeatsHost({ onError }: { onError: (message: string) => void }) {
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  useEffect(() => {
    let request = 0;
    const open = async (event: Event) => {
      const { projectId, terminalId, info } = (event as CustomEvent<SeatsRequest>).detail ?? {};
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const mine = ++request;
      // The dialog's code loads while its data is read. A failed load still reaches the dialog's mount, as before.
      loadDialog().catch(() => {});
      const seats = info ?? await window.agentrix?.routingSeats?.(projectId, terminalId).catch(() => null);
      if (request === mine && seats) setDialog({ projectId, terminalId, info: seats, opener, request: mine });
    };
    window.addEventListener(OPEN_SEATS, open);
    return () => { request++; window.removeEventListener(OPEN_SEATS, open); };
  }, []);

  return dialog && <Suspense fallback={null}><SeatsLead dialog={dialog} onError={onError}
    onClose={() => { setDialog(null); dialog.opener?.focus(); }} /></Suspense>;
}

const leadOf = (screen: Screen | null): LeadScreen | null =>
  screen && { sessionId: screen.sessionId, agent: screen.agent, agentVersion: screen.agentVersion };
const sameLead = (a: LeadScreen | null, b: LeadScreen | null) =>
  a?.sessionId === b?.sessionId && a?.agent === b?.agent && a?.agentVersion === b?.agentVersion;

// The open dialog with the CLI its terminal runs: it redraws when that CLI or its version changes, not while the CLI works.
export function SeatsLead({ dialog, onError, onClose }: { dialog: OpenDialog; onError: (message: string) => void; onClose: () => void }) {
  const lead = useScreenValue(dialog.terminalId ?? '', undefined, leadOf, sameLead);
  return <SeatsDialog key={dialog.request} info={dialog.info} projectId={dialog.projectId} terminalId={dialog.terminalId} lead={lead}
    onError={onError} onClose={onClose} />;
}
