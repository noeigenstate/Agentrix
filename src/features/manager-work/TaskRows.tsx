// The tasks of the column, each a row: an open one leads to its place in the Researcher's conversation and unfolds its members and last report; an ended one
// leads there too and opens its result (TaskResult.tsx) in its own place.
import { memo, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowUpRight, CaretDown, ChatCircleText, Check, CheckCircle, Circle, CircleDashed, GitDiff, Pause, Question, Stop, Users, Warning, X, XCircle } from '@phosphor-icons/react';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { t } from '../../shared/i18n';
import { roleName, type SeatNames } from '../../shared/role-steps.ts';
import { dayClock, knownTime, relativeTime, relativeTimeChange } from '../../shared/time.ts';
import { useNow, wakeAt } from '../../shared/useNow.ts';
import { questionOf } from './needs.ts';
import { TaskResult, useCut } from './TaskResult';
import { firstLine, keyOf, PART_WORDS, partsBack, titleOf, WORK_WORDS, type PartMark, type ShownPart, type ShownTask, type WorkMark, type WorkRow } from './work-list.ts';

// Only the time itself is drawn again as it goes on, never its row.
export function Elapsed({ since }: { since: number }) {
  return <time>{elapsedClock(useNow(Date.now) - since)}</time>;
}
type Told = { at: number; word: (at: number, now: number) => string; change: (at: number, now: number) => number | null };
function Time({ at, word, change }: Told) {
  const now = Date.now(), wait = change(at, now), [woken, wake] = useState(0);
  useEffect(() => wakeAt(wait === null ? null : now + wait, () => wake(count => count + 1)), [at, woken]); // eslint-disable-line react-hooks/exhaustive-deps -- once for each change of its words
  return <time>{word(at, now)}</time>;
}
const toMidnight = (_at: number, now: number) => new Date(now).setHours(24, 0, 0, 0) - now;
const Ago = ({ at }: { at: number }) => <Time at={at} word={relativeTime} change={relativeTimeChange} />;

/** When its state began: the work of a task under way, the end of an ended one. */
export const startOf = ({ since, at }: Pick<ShownTask, 'since' | 'at'>) => knownTime(since) ?? knownTime(at);

// Each state has a shape of its own.
const MARKS: Record<WorkMark, ReactNode> = { asks: <Question size={18} weight="fill" />, awaiting: <Question size={18} weight="fill" />, stuck: <Warning size={18} weight="fill" />,
  working: <CircleDashed size={18} weight="bold" />, settling: <ChatCircleText size={18} />, paused: <Pause size={14} weight="fill" />, waiting: <Circle size={18} />,
  unstarted: <Warning size={18} weight="fill" />,
  done: <CheckCircle size={18} weight="fill" />, failed: <XCircle size={18} weight="fill" /> };
const PART_MARKS: Record<PartMark, ReactNode> = { waiting: <i />, working: <i />, done: <Check size={14} />, failed: <X size={14} />, stopped: <Stop size={14} weight="fill" />,
  awaiting: <Question size={14} weight="fill" />, stuck: <Warning size={14} weight="fill" /> };
const Mark = ({ state, shape }: { state: WorkMark | PartMark; shape: ReactNode }) => <span className={`work-mark is-${state}`} aria-hidden="true">{shape}</span>;

/** What a click does, always by what is known now: a row that is not drawn again keeps the ref. stay: the result alone, and the conversation as it is. */
export type Acts = { showTask: (task: ShownTask) => void; openPart: (part: ShownPart, button: HTMLElement) => void; openResult: (task: ShownTask, stay?: boolean) => void;
  /** Why the task did not go on, in the owner's words; null once it does. */
  resume: (task: ShownTask) => Promise<string | null> };
type RowProps = WorkRow & { acts: RefObject<Acts>; names: SeatNames; language: string; projectId: string;
  /** new: an ended task not looked at yet; first: such a one while nothing else asks for the eye; opened: its result is open. */
  place?: 'new' | 'first' | 'earlier'; opened?: boolean };

function Parts({ parts, acts, names }: { parts: readonly ShownPart[] } & Pick<RowProps, 'acts' | 'names'>) {
  return <ul className="work-parts" aria-label={t('各部分')}>
    {/* By place: a part keeps its button, and with it the focus, when another run goes on with it. */}
    {parts.map((part, index) => {
      const name = roleName(names, part.seat, t) ?? part.seat;
      return <li key={index}><button type="button" className="work-part" aria-haspopup="dialog" title={`${name} · ${part.title}`}
        onClick={event => acts.current.openPart(part, event.currentTarget)}>
        <span className="work-part-name">{name}</span><Mark state={part.state} shape={PART_MARKS[part.state]} /><span className="work-part-state">{t(PART_WORDS[part.state])}</span></button></li>;
    })}</ul>;
}

// Past so many parts the bars would be thinner than can be counted.
const MOST_BARS = 20;
function Progress({ task, bars }: { task: ShownTask; bars: boolean }) {
  const done = partsBack(task), all = task.parts.length;
  return <span className="work-progress">{bars && all <= MOST_BARS && <span className="work-bars" aria-hidden="true">
    {task.parts.map((_, index) => <i key={index} className={index < done ? 'is-back' : undefined} />)}</span>}
    {t('{done} / {all} 部分已交回', { done, all })}</span>;
}

function useQuestion(id: string | null) {
  const [asked, setAsked] = useState<{ id: string; words: string } | null>(null);
  useEffect(() => {
    if (!id) return;
    let wanted = true;
    void questionOf(id).then(question => { if (wanted && question) setAsked({ id, words: firstLine(question.text) }); });
    return () => { wanted = false; };
  }, [id]);
  return asked?.id === id ? asked?.words : null;
}

// The owner's word that a task their Stop paused goes on. It is there until main says so.
function Continue({ task, name, acts }: { task: ShownTask; name: string } & Pick<RowProps, 'acts'>) {
  const [asked, setAsked] = useState(false), [refused, setRefused] = useState<string | null>(null);
  const press = async () => {
    if (asked) return;
    setAsked(true); setRefused(null);
    setRefused(await acts.current.resume(task)); setAsked(false);
  };
  return <>{refused && <div className="work-report" role="alert"><p>{refused}</p></div>}
    <button type="button" className="work-more" aria-label={`${t('继续')} · ${name}`} aria-busy={asked} onClick={() => void press()}>{t('继续')}</button></>;
}

const leads = ({ asks, letter }: ShownTask) => !!(asks || letter);
function OpenTask({ task, mark, stopped, why, acts, names }: RowProps) {
  const [picked, setPicked] = useState<boolean | null>(null), words = useRef<HTMLSpanElement>(null), id = useId(), asked = useQuestion(task.asks);
  // What holds a stuck or a waiting member up is one click away.
  const held = mark === 'stuck' || mark === 'awaiting', open = picked ?? held;
  const { last, parts } = task, question = asked || task.unheard && !task.asks && last && firstLine(last.text);
  const name = titleOf(task, t), long = useCut(words, open, name), unfolds = parts.length > 0 || !!last || long;
  const at = mark === 'paused' ? stopped : mark === 'settling' ? startOf(task) : null, title = <span ref={words} className="work-title">{name}</span>;
  const word = mark === 'waiting' || mark === 'working' && parts.length ? null : mark === 'asks' && question || t(WORK_WORDS[mark]);
  return <li className={`work-task is-${mark}${held || mark === 'asks' ? ' is-needed' : ''}${open ? ' is-open' : ''}`} data-task={keyOf(task)}>
    <div className={`work-head${leads(task) ? ' is-way' : ''}`}><Mark state={mark === 'unstarted' ? 'failed' : mark} shape={MARKS[mark]} />
      {leads(task) ? <button type="button" className="work-go" title={t('在对话中查看')} onClick={() => acts.current.showTask(task)}>{title}</button> : title}
      {(word || parts.length > 0) && <span className="work-meta">{word && <span className="work-word">{word}</span>}{why && <span className="work-why" title={t(why)}>{t(why)}</span>}
        {at !== null && <span><Ago at={at} /></span>}{parts.length > 0 && <Progress task={task} bars={mark === 'working'} />}</span>}
      {unfolds ? <button type="button" className="work-caret" aria-label={`${parts.length ? `${t('成员')} ${parts.length}` : t('展开')} · ${name}`} title={t(open ? '收起' : '展开')}
        aria-expanded={open} aria-controls={id} onClick={() => setPicked(!open)}>{parts.length > 0 && <><Users size={18} />{parts.length}</>}<CaretDown className="work-turn" size={14} /></button>
        : leads(task) && <ArrowUpRight className="work-arrow" size={14} aria-hidden="true" />}</div>
    {task.state === 'paused' && <Continue task={task} name={name} acts={acts} />}
    {unfolds && <div id={id} hidden={!open}>{open && <>
      {last && <div className="work-report"><small>{t('最近汇报')} · <Ago at={last.at} /></small><p>{last.text}</p></div>}
      {parts.length > 0 && <Parts parts={parts} acts={acts} names={names} />}</>}</div>}
  </li>;
}

function EndedTask({ task, mark, place, opened = false, projectId, acts, names }: RowProps) {
  const id = useId(), name = titleOf(task, t), at = startOf(task), fresh = place !== 'earlier', why = task.last ? firstLine(task.last.text) : '';
  const word = t(fresh && !opened && mark === 'done' ? '有新结果' : WORK_WORDS[mark]), go = t('在对话中查看');
  // The title keeps its place among the children, and so the button the focus, as the result opens and closes around it.
  return <li className={`work-task is-${mark} is-${place}${opened ? ' is-result' : ''}`} data-task={keyOf(task)}>
    <div className="work-head is-way"><Mark state={mark} shape={MARKS[mark]} />
      {opened && <span className="work-meta"><span className="work-word">{word}</span>{at !== null && <span><Time at={at} word={dayClock} change={toMidnight} /></span>}</span>}
      <button type="button" className="work-go" title={opened ? t('收起') : leads(task) ? go : t('展开')} aria-expanded={opened} aria-controls={opened ? id : undefined}
        onClick={() => acts.current.openResult(task)}><span className="work-title">{name}</span></button>
      {opened ? leads(task) && <button type="button" className="icon-button work-there" title={go} aria-label={go} onClick={() => acts.current.showTask(task)}><ArrowUpRight size={14} /></button>
        : <>{place === 'first' && mark === 'done' && why && <span className="work-why">{why}</span>}
          <span className="work-meta is-line"><span className="work-word">{word}</span>{!fresh && at !== null && <span><Ago at={at} /></span>}
            {fresh && mark === 'failed' && why && <span className="work-why">{why}</span>}</span>
          {fresh && task.files.length > 0 && <button type="button" className="work-changes" aria-label={`${t('改动')} · ${name}`} onClick={() => acts.current.openResult(task, true)}>
            <GitDiff size={14} aria-hidden="true" />{t('改动')}</button>}</>}</div>
    {opened && <TaskResult id={id} projectId={projectId} task={task} members={<Parts parts={task.parts} acts={acts} names={names} />} />}
  </li>;
}

const DrawnTask = (props: RowProps) => props.place ? <EndedTask {...props} /> : <OpenTask {...props} />;
// Main sends the whole project anew with every step of a working member: a task that says the same is not drawn for it.
export const TaskRow = memo(DrawnTask, ({ task, ...before }, { task: next, ...after }) =>
  (Object.keys(after) as (keyof typeof after)[]).every(key => before[key] === after[key]) && JSON.stringify(task) === JSON.stringify(next));
