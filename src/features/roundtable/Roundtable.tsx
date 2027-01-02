// The roundtable: the researchers of one discussion around its question, each a button with its state, the newest answer's first words in the middle and the
// answer asked for beside the table. Narrow or low, the same seats are a plain list (roundtable.css).
import { useEffect, useLayoutEffect, useRef, type CSSProperties } from 'react';
import { ArrowUUpLeft, Check, Hammer, WarningCircle, X } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { IconButton } from '../../shared/IconButton';
import { revealMessage } from '../../shared/message-jump.ts';
import { useNativeValue } from '../native-session/native-store.ts';
import { discussing, type DiscussionItem, type RunItem } from '../room/room-live';
import { foldTable, readAnswer, replyAfter, type Reply, type Table } from './roundtable-store.ts';
import type { RoundtableParts } from './RoundtableHost';
import { MOST_SEATS, seatPlaces } from './seats.ts';
import './roundtable.css';

type Props = { table: Table; item: DiscussionItem; projectId: string; terminalId: string; parts: RoundtableParts; onError: (message: string) => void };
const ANSWER = 'roundtable-answer';
const endOf = (run: RunItem) => run.dispatch?.endedAt ?? run.at ?? 0;
const answered = (run: RunItem) => !!run.handback && run.dispatch?.state !== 'failed';

// One with an answer opens it beside the table, and closes it again; any other opens its member window.
function SeatButton({ run, newest, reading, projectId, terminalId, parts }: { run: RunItem; newest: boolean; reading: boolean } & Omit<Props, 'table' | 'item' | 'onError'>) {
  const { name, model, mark, state, look, open, clock } = parts.useSeat({ projectId, terminalId }, run), own = run.handback
    ? { 'aria-expanded': reading, 'aria-controls': reading ? ANSWER : undefined, title: t(reading ? '收起回答' : '展开回答'), onClick: () => readAnswer(projectId, reading ? null : run.runId) }
    : { 'aria-haspopup': 'dialog' as const, title: t('查看进度'), onClick: parts.openMember(projectId, run) };
  return <button type="button" data-run={run.runId} className={`roundtable-seat is-${look}${newest ? ' is-newest' : ''}`} {...own}>
    <span className="roundtable-mark" aria-hidden="true">{mark}</span>
    <span className="roundtable-who"><b>{name}</b>{model && <span className="roundtable-model">{model}</span>}
      <span className="roundtable-state">{clock !== null ? <span className="activity-routing-hammer"><Hammer size={14} aria-hidden="true" /></span>
        : look === 'failed' || look === 'stuck' ? <WarningCircle size={14} weight="fill" aria-hidden="true" /> : look === 'done' && !open && <Check size={14} aria-hidden="true" />}
        <span className="roundtable-words" title={state}>{state}</span>{clock !== null && <time>{clock}</time>}</span></span>
  </button>;
}

// The answer being read. It takes the keyboard as the owner opens it, and gives it back to its seat.
function AnswerPanel({ run, name, projectId, terminalId, parts, onError }: { run: RunItem; name: string } & Omit<Props, 'table' | 'item'>) {
  const box = useRef<HTMLElement>(null), { Answer } = parts;
  useLayoutEffect(() => {
    const panel = box.current, table = panel?.closest('.roundtable');
    panel?.focus({ preventScroll: true });
    return () => { if (panel?.contains(document.activeElement)) table?.querySelector<HTMLElement>(`[data-run="${CSS.escape(run.runId)}"]`)?.focus({ preventScroll: true }); };
  }, [run.runId]);
  return <aside id={ANSWER} ref={box} className="roundtable-answer" tabIndex={-1} aria-label={name}>
    <header><b>{name}</b><IconButton label={t('收起回答')} onClick={() => readAnswer(projectId, null)}><X size={16} /></IconButton></header>
    <div className="roundtable-answer-words" tabIndex={0}><Answer item={run} projectId={projectId} terminalId={terminalId} onError={onError} /></div>
  </aside>;
}

// Where the focus goes as the table comes and goes: what the owner had in the conversation's words, which are out of reach under it, to the table; what is in the
// table to the message box as it folds. Focus anywhere else, the message box first of all, is left alone.
function useTableFocus(terminalId: string) {
  const table = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const area = table.current?.parentElement;
    if (area?.querySelector('.reading-scroll')?.contains(document.activeElement)) table.current!.focus({ preventScroll: true });
    area?.toggleAttribute('data-roundtable', true);
    return () => { area?.toggleAttribute('data-roundtable', false); if (document.activeElement?.closest('.roundtable'))
      document.querySelector<HTMLElement>(`[data-terminal-id="${CSS.escape(terminalId)}"] .reading-composer textarea`)?.focus({ preventScroll: true }); };
  }, [terminalId]);
  return table;
}

// How many have answered, then the lead's summary: once it is there the table folds to show it, and waits with a button while an answer is read.
function Foot({ table, item, lead }: { table: Table; item: DiscussionItem; lead: string }) {
  const { projectId, terminalId, reading, openedAt } = table, ended = !discussing(item), since = Math.max(...item.runs.map(endOf));
  const told = useNativeValue(all => { const found = ended ? replyAfter(all.get(terminalId)?.model, since) : null; return found && JSON.stringify(found); });
  const reply = told ? JSON.parse(told) as Reply : null, arrived = !!reply && reply.at >= openedAt;
  const show = () => { foldTable(projectId); if (reply?.id) void revealMessage(terminalId, [reply.id]); };
  useEffect(() => { if (arrived && !reading) show(); }, [arrived, reading]);
  const count = t('{done} / {of} 人已回答', { done: item.runs.filter(answered).length, of: Math.max(item.of, item.runs.length) });
  return <footer className="roundtable-foot"><span role="status">{[count, ended && !reply && t('{lead}正在写总结', { lead })].filter(Boolean).join(' · ')}</span>
    {reply?.id && <button type="button" className="button secondary small" onClick={show}>{t('看总结')}</button>}</footer>;
}

export function Roundtable({ table, item, projectId, terminalId, parts, onError }: Props) {
  const box = useTableFocus(terminalId), { lead, nameOf, opening } = parts.useTalk({ projectId, terminalId }), shared = { projectId, terminalId, parts };
  const count = Math.max(item.of, item.runs.length), places = count <= MOST_SEATS ? seatPlaces(count) : null;
  const newest = item.runs.filter(answered).reduce<RunItem | null>((last, run) => last && (last.handback!.at ?? 0) > (run.handback!.at ?? 0) ? last : run, null);
  const read = item.runs.find(run => run.runId === table.reading && run.handback);
  return <section ref={box} className="roundtable" tabIndex={-1} aria-label={t('圆桌讨论')}>
    <header className="roundtable-head"><h2>{t('圆桌讨论')}</h2><span>{t('{count} 人', { count })}</span>
      <button type="button" className="button secondary small" onClick={() => foldTable(projectId)}><ArrowUUpLeft size={14} aria-hidden="true" />{t('收起圆桌')}</button></header>
    <div className="roundtable-room">
      <div className="roundtable-box"><div className={`roundtable-table${places ? '' : ' is-list'}`}>
        <div className="roundtable-middle"><p className="roundtable-question" title={item.question}>{item.question}</p>
          {newest && <div className="roundtable-newest"><b>{nameOf(newest)}</b>{opening(newest)}</div>}</div>
        <ol>{Array.from({ length: count }, (_, index) => { const run = item.runs[index], place = places?.[index];
          return <li key={run?.runId ?? index} className={place && `is-${place.side}`} style={place && { '--seat-angle': `${place.angle}deg` } as CSSProperties}>
            {run ? <SeatButton run={run} newest={run === newest} reading={run === read} {...shared} />
              : <button type="button" className="roundtable-seat is-empty" disabled><span className="roundtable-mark" aria-hidden="true" />
                <span className="roundtable-who"><span className="roundtable-state">{t('未开始')}</span></span></button>}</li>; })}</ol>
      </div></div>
      {read && <AnswerPanel run={read} name={nameOf(read)} onError={onError} {...shared} />}
    </div>
    <Foot table={table} item={item} lead={lead} />
  </section>;
}
