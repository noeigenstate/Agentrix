// The dialog a stuck member's card (its red dot) opens: which task it is stuck on, for how long, why, and its last words when its record has
// them; then 结束这次任务 (stops the run), 结束并让它接着做 (stops it, then asks it in the room to carry on, which resumes its last conversation)
// and 再等等 (tells main to judge it again from now). Esc, the close button and a done action close it; focus returns to the card.
import { useEffect, useRef, useState } from 'react';
import { X } from '@phosphor-icons/react';
import type { RunStep } from '../../shared/types';
import { showModalHeld } from '../../shared/held-turns.ts';
import { t } from '../../shared/i18n';
import { stuckMinutes, stuckWords, type MemberStuck } from '../../shared/member-state.ts';
import { stopProblem } from './AgentCalls';
import type { CallRow } from './subagent-splits.ts';
import type { Member } from './team-directory.ts';
import { useRunView } from './useRunView.ts';

type Busy = 'stop' | 'restart' | 'wait' | null;
const problem = (error: unknown) => String((error as Error)?.message || error);

// The last thing it said in its run's record, if anything.
const lastWords = (steps: readonly RunStep[] | undefined) => [...steps ?? []].reverse().find(step => step.act === 'say' && step.said?.trim())?.said?.trim() ?? null;

// Main says in these words (electron/app/room-send.cjs ENDED_ONLY) that the task is over and its work did not go on.
const endedOnly = (error: string | null) => !!error?.startsWith(t('这次任务已经结束，但没有接着做：{reason}', { reason: '' }));

// Why it is stuck, for a place that says its minutes beside it: a silent run's reason leaves them out.
export const stuckReason = (stuck: MemberStuck, now: number) => stuck.reason === 'silent' ? t('没有动静') : stuckWords(stuck, now, t);

// Stop the run; with `resume`, then ask the member in the room to carry on (main resumes its last conversation). Resolves to an error in words, or null.
export async function settleStuck({ projectId, row, runId, resume }: { projectId: string; row: CallRow; runId: string; resume: boolean }) {
  if (!resume) return stopProblem(row.terminalId, row.item.id);
  const result = await window.agentrix.room.stopAndResume(projectId, row.terminalId, runId);
  return result.ok ? null : result.error;
}

export function StuckDialog({ projectId, member, stuck, now, onAct, onClose }: {
  projectId: string; member: Member; stuck: { row: CallRow; stuck: MemberStuck }; now: number; onAct?: () => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null), [busy, setBusy] = useState<Busy>(null), [error, setError] = useState<string | null>(null);
  useEffect(() => showModalHeld(dialog.current), []);
  // A modal dialog keeps the rest of the page inert while it is open, so it closes before the card takes focus back.
  const close = () => { dialog.current?.close(); onClose(); };
  const read = useRunView(projectId, stuck.stuck.runId), view = read.view && 'steps' in read.view ? read.view : null;
  const said = lastWords(view?.steps), titleId = `stuck-${projectId}-${member.seat}`, ended = endedOnly(error);
  const act = (kind: Exclude<Busy, null>, run: () => Promise<string | null>) => async () => {
    setBusy(kind); setError(null); onAct?.();
    const failed = await run().catch(problem);
    setBusy(null);
    if (failed) setError(failed); else close();
  };
  const wait = act('wait', async () => {
    const reply = await window.agentrix.waitStuckRole?.(projectId, stuck.stuck.runId);
    return reply ? reply.ok ? null : reply.error : t('这项任务的状态已经变了，请重新打开看看。');
  });
  const settle = (resume: boolean) => act(resume ? 'restart' : 'stop', () => settleStuck({ projectId, row: stuck.row, runId: stuck.stuck.runId, resume }));
  // While an action runs the dialog stays: its answer closes it or says why not, and Esc or the close button would leave that answer to no one.
  // The browser closes it all the same at a second Esc: it opens again, and closed at any other time the parent is told.
  return <dialog ref={dialog} className="settings-dialog stuck-dialog" aria-labelledby={titleId} onCancel={event => { event.preventDefault(); if (!busy) close(); }}
    onClose={() => { if (busy) dialog.current?.showModal(); else onClose(); }}>
    <div className="dialog-content">
      <div className="dialog-heading"><h2 id={titleId}>{t(ended ? '{name} 没有接着做' : '{name} 卡住了', { name: member.name })}</h2>
        <button type="button" className="icon-button" aria-label={t('关闭')} disabled={!!busy} onClick={close}><X size={16} /></button></div>
      {!ended && <dl className="stuck-facts">
        <dt>{t('卡在')}</dt><dd>{stuck.row.item.title}</dd>
        <dt>{t('情况')}</dt><dd className="is-bad">{stuckReason(stuck.stuck, now)}</dd>
        <dt>{t('卡了多久')}</dt><dd>{t('{minutes} 分钟', { minutes: stuckMinutes(stuck.stuck, now) })}</dd>
        {said && <><dt>{t('最后说的话')}</dt><dd className="stuck-said">{said}</dd></>}
      </dl>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-footer">
        {ended ? <button type="button" className="button" onClick={close}>{t('关闭')}</button> : <>
        <button type="button" className="button secondary" disabled={!!busy} onClick={wait}>{busy === 'wait' ? t('处理中…') : t('再等等')}</button>
        <span className="stuck-actions">
          <button type="button" className="button" disabled={!!busy} onClick={settle(false)}>{busy === 'stop' ? t('处理中…') : t('结束这次任务')}</button>
          {!member.temporary && <button type="button" className="button primary" disabled={!!busy} onClick={settle(true)}>
            {busy === 'restart' ? t('处理中…') : t('结束并让它接着做')}</button>}
        </span></>}
      </div>
    </div>
  </dialog>;
}
