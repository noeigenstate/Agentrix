// Where the owner is, in the title bar: 全部项目, and after it the open project, whose name opens the list of projects. In the overview the way back to the
// project open last stands beside it. Going anywhere asks about unsaved text first (App.tsx).
import { useEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUUpLeft, CaretDown, CaretRight, CaretUp, Check, Folder, FolderOpen, GitFork, Question, Shield, SquaresFour, Warning } from '@phosphor-icons/react';
import { shortcut } from '../shortcuts/shortcuts';
import { t } from '../../shared/i18n';
import { moveThrough } from './menu-keys.ts';
import type { ProjectLine } from './project-line.ts';
import './project-path.css';

const MENU_GAP = 4;
type Place = { left: number; top: number };

// A name's tooltip, only where the name is cut: on the button it would be read after the same name.
const wholeName = ({ currentTarget: name }: PointerEvent<HTMLElement>) => { name.title = name.scrollWidth > name.clientWidth ? name.textContent! : ''; };

// Each state's mark has a shape of its own; only what needs the owner has amber or, stuck, red (project-path.css).
const StateMark = ({ state, asks }: Pick<ProjectLine, 'state' | 'asks'>) => <i className="project-path-mark" aria-hidden="true">
  {asks === 'permission' ? <Shield size={16} /> : asks === 'task' ? <GitFork size={16} /> : asks ? <Question size={16} weight="fill" />
    : state === 'stuck' ? <Warning size={16} weight="fill" /> : <b />}</i>;

function Row({ project: { id, name, state, asks, word }, current, onChoose }: { project: ProjectLine; current: boolean; onChoose: (id: string) => void }) {
  return <button type="button" role="menuitemradio" aria-checked={current} onClick={() => onChoose(id)}>
    {current ? <FolderOpen size={16} /> : <Folder size={16} />}<span onPointerEnter={wholeName}>{name}</span>
    {current ? <small>{t('当前')}<Check size={16} /></small> : word && <small className={`is-${state}`}><StateMark state={state} asks={asks} />{t(word)}</small>}</button>;
}

// The open project's name and, while it is open, the list. The list is drawn on the page body: the title bar clips what hangs out of it.
export function ProjectName({ open: project, projects, onOpen }: { open: ProjectLine; projects: readonly ProjectLine[]; onOpen: (id: string) => void }) {
  const [place, setPlace] = useState<Place | null>(null), trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null), shown = place !== null;
  const close = () => { setPlace(null); trigger.current?.focus(); };
  const toggle = () => {
    if (shown) return close();
    const button = trigger.current!;
    setPlace({ left: button.getBoundingClientRect().left, top: button.closest('.titlebar')!.getBoundingClientRect().bottom + MENU_GAP });
  };
  useEffect(() => {
    if (!shown) return;
    menu.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    const away = () => setPlace(null);
    const outside = (event: globalThis.PointerEvent) => { const target = event.target as Node; if (!menu.current?.contains(target) && !trigger.current?.contains(target)) away(); };
    document.addEventListener('pointerdown', outside, true); addEventListener('resize', away);
    return () => { document.removeEventListener('pointerdown', outside, true); removeEventListener('resize', away); };
  }, [shown]);
  // A shortcut may go to another project under the open list.
  useEffect(() => setPlace(null), [project.id]);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // Tab goes on from the button.
    if (event.key === 'Tab') return close();
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); return close(); }
    moveThrough([...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]')], event);
  };
  // The focus gone to anything but the button (a dialog a shortcut opened, another window) closes the list.
  const onBlur = (event: FocusEvent) => {
    const next = event.relatedTarget as Node | null;
    if (!menu.current?.contains(next) && next !== trigger.current) setPlace(null);
  };
  const choose = (id: string) => { close(); if (id !== project.id) onOpen(id); };
  return <>
    <button type="button" ref={trigger} className="project-path-name" aria-current="page" aria-haspopup="menu" aria-expanded={shown} onClick={toggle}>
      <span onPointerEnter={wholeName}>{project.name}</span>{shown ? <CaretUp size={12} /> : <CaretDown size={12} />}</button>
    {place && createPortal(<div ref={menu} className="dropdown project-path-menu" role="menu" aria-label={t('切换项目')} tabIndex={-1}
      style={{ '--at': `${place.left}px`, top: place.top } as CSSProperties} onKeyDown={onKeyDown} onBlur={onBlur}>
      <p aria-hidden="true">{t('切换项目')}</p>
      {projects.map(line => <Row key={line.id} project={line} current={line.id === project.id} onChoose={choose} />)}
    </div>, document.body)}
  </>;
}

// backTo: the project open last, in the overview. None of it where there was none or it is gone.
export function ProjectPath({ projects, openId, backTo, onAll, onOpen }: {
  projects: readonly ProjectLine[]; openId: string | null; backTo: string | null; onAll: () => void; onOpen: (id: string) => void;
}) {
  const open = projects.find(({ id }) => id === openId), last = openId === null && projects.find(({ id }) => id === backTo);
  return <nav className="home-nav" aria-label={t('页面')}>
    <button type="button" data-nav="all" aria-current={open ? undefined : 'page'} title={open && t('返回全部项目 · {key}', { key: shortcut('overview') })} onClick={onAll}>
      <SquaresFour size={16} />{t('全部项目')}<span className="home-nav-count">{projects.length}</span></button>
    {open && <><CaretRight className="project-path-step" size={12} aria-hidden="true" /><ProjectName open={open} projects={projects} onOpen={onOpen} /></>}
    {last && <button type="button" data-nav="back" onClick={() => onOpen(last.id)}><ArrowUUpLeft size={16} /><span onPointerEnter={wholeName}>{t('回到 {name}', { name: last.name })}</span></button>}
  </nav>;
}
