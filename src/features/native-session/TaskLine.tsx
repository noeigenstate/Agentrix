// The agent's to-do list beside the working line, in the same row: "2/5 · the step in hand" while its turn runs, and the short list over the conversation
// once the owner opens it. It reads the list from the store by itself, so a list that changes draws this line and not the conversation around it. Neither the
// line nor the list takes room in the conversation (task-line.css), so nothing moves when they come or go.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { CaretDown, CheckCircle, Circle, RadioButton } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import type { NativeTasks } from './native-model.ts';
import { useNativeTasks } from './native-store.ts';
import './task-line.css';

type Status = NativeTasks['steps'][number]['status'];
const MARKS = { completed: CheckCircle, 'in-progress': RadioButton, pending: Circle };
const stateWord = (status: Status) => status === 'completed' ? t('已完成') : status === 'in-progress' ? t('进行中') : t('未开始');
// The step in hand, else the one that comes next.
function stepWords(steps: NativeTasks['steps']) {
  const current = steps.find(({ status }) => status === 'in-progress'), next = steps.find(({ status }) => status === 'pending');
  return current ? current.step : next ? t('接下来：{step}', { step: next.step }) : t('全部完成');
}

// The list each terminal has open, by its turn and whether all of it is done: another turn, or the last step done, closes it. Kept outside the line, which is
// mounted anew when the working line moves into the turn's reply.
const opened = new Map<string, string>();
// Where the open list lies: on the side of the row with more room in the conversation's view, and no higher than that room.
type Place = { below: boolean; room: number };
const GAP = 12;

// children: the working line.
export function TaskLine({ terminalId, sessionId, children }: { terminalId: string; sessionId: string; children: ReactNode }) {
  const tasks = useNativeTasks(terminalId), row = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null), listId = useId();
  const [place, setPlace] = useState<Place | null>(null), [, redraw] = useState(0);
  const steps = tasks?.steps ?? [], done = steps.filter(({ status }) => status === 'completed').length;
  const key = `${sessionId}/${tasks?.round}/${done === steps.length}`, open = !!tasks && opened.get(terminalId) === key;
  const show = (on: boolean) => { if (on) opened.set(terminalId, key); else opened.delete(terminalId); redraw(count => count + 1); };
  useLayoutEffect(() => {
    if (!open) { opened.delete(terminalId); return; }
    const at = row.current?.getBoundingClientRect(), view = row.current?.closest('.reading-scroll')?.getBoundingClientRect();
    if (!at || !view) return;
    const above = at.top - view.top, under = view.bottom - at.bottom;
    setPlace({ below: under > above, room: Math.max(above, under) - GAP });
  }, [open, terminalId]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!row.current?.contains(event.target as Node)) show(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  // An Esc pressed here closes the list; one pressed in the message box is still the agent's stop.
  const escape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !open) return;
    event.preventDefault(); event.stopPropagation();
    show(false); button.current?.focus();
  };
  const step = stepWords(steps), count = `${done}/${steps.length}`;
  return <div className="task-row" ref={row} onKeyDown={escape}
    onBlur={event => { if (open && event.relatedTarget && !row.current?.contains(event.relatedTarget as Node)) show(false); }}>
    {children}
    {tasks && <button type="button" ref={button} className="task-line" aria-expanded={open} aria-controls={open ? listId : undefined}
      aria-label={t('任务清单 {progress}', { progress: `${count} · ${step}` })} title={step} onClick={() => show(!open)}>
      <span className="task-line-count">{count}</span><span className="task-line-step">· {step}</span><CaretDown size={12} aria-hidden="true" />
    </button>}
    {open && <ul id={listId} className={`task-list${place?.below ? ' is-below' : ''}`} tabIndex={0} aria-label={t('任务清单')}
      style={place ? { maxHeight: `min(280px, ${place.room}px)` } : undefined}>
      {steps.map(({ step: words, status }, index) => {
        const Mark = MARKS[status];
        return <li key={index} data-status={status}><Mark size={16} weight={status === 'pending' ? 'regular' : 'fill'} aria-label={stateWord(status)} /><span>{words}</span></li>;
      })}
    </ul>}
  </div>;
}
