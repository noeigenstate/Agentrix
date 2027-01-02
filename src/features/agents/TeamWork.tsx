import { memo, useCallback, useRef, useState, type ReactNode } from 'react';
import { CaretDown, CaretRight, Circle, Clock, Hammer, Robot, Warning } from '@phosphor-icons/react';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { t } from '../../shared/i18n';
import { keepUnchanged } from '../../shared/keep-unchanged.ts';
import { roleIconOf } from '../../shared/routing-role-icons.ts';
import { speakerIconOf } from './AgentBrandIcon.ts';
import { PHASE_WORDS } from './member-window.ts';
import { useClock } from './subagent-splits.ts';
import { useRunPhase } from './team-directory.ts';
import type { Person, TeamWork } from './team-work.ts';

// What the right column shows of the team (team-work.ts): who works on what and for how long, who waits for the owner or is stuck, who stands by, with what it handed back unread, and who is offline.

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

// Drawn again alone as main tells the run's next phase.
function RunPhase({ run }: { run: string }) {
  const phase = useRunPhase(run), word = phase && t(PHASE_WORDS[phase]);
  return word && <span className="team-person-phase soft-tag" title={word}>{word}</span>;
}

// The mark the conversation gives it: the maker of its model, else its program's, else its role's own.
function PersonAvatar({ id, agent, model, temporary }: Pick<Person, 'id' | 'agent' | 'model' | 'temporary'>) {
  const Mark = agent ? speakerIconOf(model, agent) : temporary ? Robot : roleIconOf(id);
  return <span className="team-person-avatar" aria-hidden="true"><Mark size={16} /></span>;
}

function PersonMark({ state, word }: Pick<Person, 'state' | 'word'>) {
  if (state === 'idle') return null;
  if (state === 'working') return <span className="activity-routing-hammer"><Hammer size={14} aria-hidden="true" /><span className="team-unseen">{word}</span></span>;
  const Mark = state === 'offline' || state === 'held' ? Clock : Warning;
  return <span className={`team-person-state is-${state}`}>{state !== 'waiting' && <Mark size={12} aria-hidden="true" />}{word}</span>;
}

const PersonRow = memo(function PersonRow({ person, onShow }: { person: Person } & Listed) {
  const { id, name, lead, place, state, word, title, task, since, run, count, temporary, failed, unread, handed } = person, rests = state === 'idle' || state === 'offline';
  return <li><button type="button" className={`team-person${unread ? ' is-unread' : ''}`} data-person={id} aria-haspopup={lead ? undefined : 'dialog'}
    title={[place ? `${name} · ${place}` : name, title, failed, task, handed].filter(Boolean).join('\n')} onClick={event => onShow(id, event.currentTarget)}>
    {!rests && <PersonAvatar id={id} agent={person.agent} model={person.model} temporary={temporary} />}
    <span className="team-person-line">
      {state === 'idle' && <Circle size={12} aria-hidden="true" />}
      <b>{name}</b>{count > 1 && <span className="team-person-note">×{count}</span>}{temporary && <span className="team-person-note">{t('临时')}</span>}
      {place && <span className="team-person-note">{place}</span>}
      <PersonMark state={state} word={word} />
      {run && <RunPhase run={run} />}
      {failed && <span className="team-person-state is-bad"><Warning size={14} aria-hidden="true" /><span className="team-unseen">{failed}</span></span>}
      {handed && <span className="team-person-handed">{handed}</span>}
      {since !== null && <WorkTime since={since} />}
    </span>
    {task && <span className="team-person-task">{task}</span>}
  </button></li>;
});

const People = ({ people, label, ...listed }: { people: readonly Person[]; label: string } & Listed) =>
  <ul aria-label={label}>{people.map(person => <PersonRow key={person.id} person={person} {...listed} />)}</ul>;

// toggle: none where there is nobody to fold away.
function Fold({ word, count, open, toggle, children }: { word: string; count: number; open: boolean; toggle?: () => void; children?: ReactNode }) {
  if (!toggle) return <div className="team-fold"><b>{word}</b><span className="team-fold-count">{count}</span></div>;
  const Caret = open ? CaretDown : CaretRight;
  return <button type="button" className="team-fold" aria-expanded={open} onClick={toggle}>
    <b>{word}</b><span className="team-fold-count">{count}</span>{children}<Caret size={14} aria-hidden="true" /></button>;
}

// Those with nothing to do: folded to one line of names while others work, but for one with something unread and the one just opened (opened), which the focus comes back to.
function RestPart({ part, word, people, open, opened, toggle, ...listed }: {
  part: string; word: string; people: readonly Person[]; open: boolean; opened: string | null; toggle: () => void;
} & Listed) {
  const stays = ({ id, unread }: Person) => unread || id === opened, folded = people.filter(person => !stays(person)), shown = open ? people : people.filter(stays);
  return <section className="team-work-part" data-part={part}>
    <Fold word={word} count={people.length} open={open} toggle={folded.length ? toggle : undefined}>
      {!open && <span className="team-fold-names">{folded.map(({ name }) => name).join(t('、'))}</span>}</Fold>
    {shown.length > 0 && <People people={shown} label={word} {...listed} />}</section>;
}

export const TeamWorkList = memo(function TeamWorkList({ work: { working, pressing, standby, offline }, onShow, language }: { work: TeamWork } & Listed) {
  const [folded, setFolded] = useState(false), [named, setNamed] = useState(false), [away, setAway] = useState(false), [opened, setOpened] = useState<string | null>(null);
  const show = useCallback<Show>((id, button) => { setOpened(id); onShow(id, button); }, [onShow]), listed = { onShow: show, language };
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
    {standby.length > 0 && <RestPart part="standby" word={t('待命')} people={standby} open={named} opened={opened} toggle={() => { setNamed(!named); setOpened(null); }} {...listed} />}
    {offline.length > 0 && <RestPart part="offline" word={t('离线')} people={offline} open={away} opened={opened} toggle={() => { setAway(!away); setOpened(null); }} {...listed} />}
  </>;
});
