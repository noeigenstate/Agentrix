// What the two positions' conversations have in place of, or beside, the message box: the manager's bar (the owner writes to the Researcher alone), the Researcher's hints and the
// way back to one lead. Made without JSX, so both views and their tests load it as it is.
import { createContext, createElement, Fragment, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { managerAtWork } from './position-state.ts';
import type { Project } from './types';

type Translate = (text: string) => string;
export const relayed = (t: Translate) => t('你说的话由研究员转达');

// The projects whose manager's stop is on its way: pressed on its card or on its bar, both tell it, also one that is drawn later.
const asked = new Set<string>(), watchers = new Set<() => void>();
export const stopAsked = (projectId: string) => asked.has(projectId);
export const watchStops = (changed: () => void) => { watchers.add(changed); return () => { watchers.delete(changed); }; };
function setAsked(projectId: string, on: boolean) {
  if (asked.has(projectId) === on) return;
  if (on) asked.add(projectId); else asked.delete(projectId);
  for (const changed of watchers) changed();
}

/** The Stop of the manager's whole work, there as long as any of it runs: the stop is told until nothing does, and a refusal (told where it was pressed) frees the button.
  A refusal is also told when nothing runs any more (a stop that could not be saved), until the next work begins.
  going: its own session is at work, known to the page before main says so. */
export function useManagerStop(project: Project, going: boolean, errorWords: (error: string) => string) {
  const { id } = project, works = going || managerAtWork(project), read = () => stopAsked(id), stopping = useSyncExternalStore(watchStops, read, read);
  const [refused, setRefused] = useState<string | null>(null);
  useEffect(() => { if (works) setRefused(null); else setAsked(id, false); }, [id, works]);
  const press = async () => {
    setAsked(id, true); setRefused(null);
    const answer = await window.agentrix.stopManager(id).catch(error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
    if (answer.ok) return;
    setAsked(id, false); setRefused(errorWords(answer.error));
  };
  return { works, asked: works && stopping, refused, press };
}

/** The project whose manager talks in the pane, for the bar in it (ProjectTerminals). */
export const ManagerOf = createContext<Project | null>(null);
type StopProps = { t: Translate; going: boolean; errorWords: (error: string) => string };
/** Exported for its tests. */
export function DrawnStop({ t, going, project, errorWords }: StopProps & { project: Project }) {
  const stop = useManagerStop(project, going, errorWords), word = stop.asked ? t('正在停止') : t('停止');
  return createElement(Fragment, null, stop.refused && createElement('p', { className: 'form-error', role: 'alert' }, stop.refused),
    stop.works && createElement('button', { type: 'button', className: 'button small', 'aria-label': stop.asked ? word : t('停止工程经理'),
      'aria-busy': stop.asked, onClick: () => void stop.press() }, word));
}
function BarStop(props: StopProps) {
  const project = useContext(ManagerOf);
  return project && createElement(DrawnStop, { ...props, project });
}
/** going, errorWords: as in useManagerStop. */
export const relayBar = (t: Translate, going = false, errorWords: (error: string) => string = t): ReactNode => createElement('div', { className: 'position-relay' },
  createElement('p', null, relayed(t)), createElement(BarStop, { t, going, errorWords }));

export const researcherHints = (t: Translate) => [t('给研究员发消息 · Enter 发送，Shift+Enter 换行'), t('给研究员发消息 · Enter 发送'), t('给研究员发消息'), t('发消息')];

/** Offered where the Researcher cannot run: main refuses with a sentence. */
export function joinButton(t: Translate, projectId: string, onError: (message: string) => void): ReactNode {
  const join = async () => {
    const answer = await window.agentrix.leadPositions?.join(projectId).catch(error => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) }));
    if (answer && !answer.ok) onError(answer.reason);
  };
  return createElement('button', { key: 'join', type: 'button', className: 'text-button', onClick: () => void join() }, t('合回一个总指挥'));
}
