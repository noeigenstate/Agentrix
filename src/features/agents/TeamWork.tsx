import { memo, useRef, useState, type ReactNode } from 'react';
import { CaretDown, CaretRight, Circle, Clock, Hammer, Warning } from '@phosphor-icons/react';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { t } from '../../shared/i18n';
import { keepUnchanged } from '../../shared/keep-unchanged.ts';
import { useClock } from './subagent-splits.ts';
import type { Person, TeamWork } from './team-work.ts';

// What the right column shows of the team (team-work.ts): who works on what and for how long, who waits for the owner or is stuck, who stands by and who is offline.

type Show = (id: string, button: HTMLElement) => void;
// language: not read here; the words drawn inside follow it, so a list that skips its render must not skip a change of it.
type Listed = { onShow: Show; language: string };

/** The value as it was while it says the same: main sends its state many times a second, and a part with the same value is not drawn again. */
export function useKept<T>(next: T): T {
  const held = useRef(next);
  return held.current = keepUnchanged(held.current, next);
}

// The one part that moves with the second, by the clock all running times share; folded away or unseen it does not run.
function WorkTime({ since }: { since: number }) {
  const time = elapsedClock(useClock() - since);
  return <time title={t('用时 {time}', { time })}>{time}</time>;
}

function PersonMark({ state, word }: Pick<Person, 'state' | 'word'>) {
  if (state === 'idle') return null;
  if (state === 'working') return <span className="activity-routing-hammer"><Hammer size={14} aria-hidden="true" /><span className="team-unseen">{word}</span></span>;
  const Mark = state === 'offline' || state === 'held' ? Clock : Warning;
  return <span className={`team-person-state is-${state}`}><Mark size={12} aria-hidden="true" />{word}</span>;
}

const PersonRow = memo(function PersonRow({ person, onShow }: { person: Person } & Listed) {
  const { id, name, lead, state, word, title, task, since, count, temporary } = person;
  return <li><button type="button" className="team-person" data-person={id} aria-haspopup={lead ? undefined : 'dialog'} title={[name, title, task].filter(Boolean).join('\n')}
    onClick={event => onShow(id, event.currentTarget)}>
    <span className="team-person-line">
      {state === 'idle' && <Circle size={12} aria-hidden="true" />}
      <b>{name}</b>{count > 1 && <span className="team-person-note">×{count}</span>}{temporary && <span className="team-person-note">{t('临时')}</span>}
      <PersonMark state={state} word={word} />
      {since !== null && <WorkTime since={since} />}
    </span>
    {task && <span className="team-person-task">{task}</span>}
  </button></li>;
});

const People = ({ people, label, ...listed }: { people: readonly Person[]; label: string } & Listed) =>
  <ul aria-label={label}>{people.map(person => <PersonRow key={person.id} person={person} {...listed} />)}</ul>;

function Fold({ word, count, open, toggle, children }: { word: string; count: number; open: boolean; toggle: () => void; children?: ReactNode }) {
  const Caret = open ? CaretDown : CaretRight;
  return <button type="button" className="team-fold" aria-expanded={open} onClick={toggle}>
    <b>{word}</b><span className="team-fold-count">{count}</span>{children}<Caret size={14} aria-hidden="true" /></button>;
}

// Those with nothing to do: folded to one line of names while others work.
function RestPart({ part, word, people, open, toggle, ...listed }: { part: string; word: string; people: readonly Person[]; open: boolean; toggle: () => void } & Listed) {
  return <section className="team-work-part" data-part={part}>
    <Fold word={word} count={people.length} open={open} toggle={toggle}>
      {!open && <span className="team-fold-names">{people.map(({ name }) => name).join(t('、'))}</span>}</Fold>
    {open && <People people={people} label={word} {...listed} />}</section>;
}

export const TeamWorkList = memo(function TeamWorkList({ work: { working, pressing, standby, offline }, ...listed }: { work: TeamWork } & Listed) {
  const [folded, setFolded] = useState(false), [named, setNamed] = useState(false), [away, setAway] = useState(false);
  if (!working.length && !pressing.length) {
    const rest = t(offline.length ? '待命' : '全员待命');
    return <>
      {standby.length > 0 && <section className="team-work-part" data-part="standby"><h4>{rest}</h4><People people={standby} label={rest} {...listed} /></section>}
      {offline.length > 0 && <section className="team-work-part" data-part="offline"><h4>{t('离线')}</h4><People people={offline} label={t('离线')} {...listed} /></section>}
    </>;
  }
  return <>
    {working.length > 0 && <section className="team-work-part" data-part="working">
      <Fold word={t('工作中')} count={working.length} open={!folded} toggle={() => setFolded(!folded)} />
      {!folded && <People people={working} label={t('工作中')} {...listed} />}</section>}
    {pressing.length > 0 && <section className="team-work-part" data-part="pressing"><People people={pressing} label={t('等待处理')} {...listed} /></section>}
    {standby.length > 0 && <RestPart part="standby" word={t('待命')} people={standby} open={named} toggle={() => setNamed(!named)} {...listed} />}
    {offline.length > 0 && <RestPart part="offline" word={t('离线')} people={offline} open={away} toggle={() => setAway(!away)} {...listed} />}
  </>;
});
