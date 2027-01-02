// The first tab of a project whose lead is two positions: the tasks handed to the manager, what needs the owner first, then under way, next, the results the owner
// has not looked at, and the earlier ones folded. The rows are TaskRows.tsx, an opened result TaskResult.tsx, the manager itself stands at the column's foot
// (ManagerFoot.tsx). Nothing here writes to a conversation or raises a notice; Continue at a paused task asks main to let it go on.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { CaretRight, Clock } from '@phosphor-icons/react';
import { openMemberWindow, runIdOf } from '../agents/member-window.ts';
import { useStuckDialog } from '../agents/StuckDialog';
import { directoryMembers, teamRoles, useDirectorySeats } from '../agents/team-directory.ts';
import { t } from '../../shared/i18n';
import { jumpToMessage, lightMessage, onTaskAsked, revealMessage } from '../../shared/message-jump.ts';
import { positionPanes } from '../../shared/position-panes.ts';
import { managerState, positionStates } from '../../shared/position-state.ts';
import type { Project, SeatsInfo } from '../../shared/types';
import { useSeatNames } from '../../shared/useSeatNames.ts';
import { showTalk } from './ManagerFoot';
import { HeldWork } from './HeldWork';
import { activeCalls, heldOf, questionOf } from './needs.ts';
import { useSeenResults } from './seen-results.ts';
import { Elapsed, startOf, TaskRow, type Acts } from './TaskRows';
import { groupsOf, keyOf, placesOf, rowsOf, underWord, type ShownTask, type WorkRow } from './work-list.ts';
import '../agents/team-directory.css';
import './manager-work.css';

export { ManagerFoot } from './ManagerFoot';

const MOST_NEXT = 3;

// Main's word on the runs that are stuck or wait for the owner's confirmation, and what a click on a part opens.
function useParts(project: Project, info: SeatsInfo | null) {
  const projectId = project.id, active = activeCalls(project), held = heldOf(active);
  const members = directoryMembers({ roles: teamRoles(info), active, finished: [], t, unread: () => false }), stuck = useStuckDialog(projectId, members);
  const openPart: Acts['openPart'] = ({ runId, seat }, button) => {
    const member = held.get(runId) === 'stuck' && members.find(item => item.active.some(row => runIdOf(row) === runId));
    if (member) stuck.open(member, button, runId); else openMemberWindow({ projectId, seat, runId, trigger: button });
  };
  return { held, openPart, dialog: stuck.dialog };
}

// The ways between a task and the Researcher's conversation: a click on the task leads to its question or letter, a letter's line back to the task (sought; the
// sidebar offers that way and shows this tab first, ProjectExplorer.tsx), which is unfolded with those folded, brought into view and lit.
function useWays(project: Project, onShowRoom: () => Promise<boolean>, unfolded: boolean, unfold: () => void) {
  const box = useRef<HTMLElement>(null), [sought, setSought] = useState<{ no: number } | null>(null);
  const showTask = async (task: ShownTask) => {
    if (await showTalk(project, 'researcher', onShowRoom)) await revealMessage(positionPanes(project)!.researcher, placesOf(task, await questionOf(task.asks)));
  };
  useEffect(() => onTaskAsked(project.id, no => setSought({ no })), [project.id]);
  useEffect(() => {
    if (!sought) return;
    const row = box.current?.querySelector<HTMLElement>(`[data-task="${sought.no}"]`);
    if (!row && !unfolded) { unfold(); return; }
    setSought(null);
    if (row) { jumpToMessage(row); lightMessage(row); }
  }, [sought, unfolded]); // eslint-disable-line react-hooks/exhaustive-deps -- once for each task sought, and again once the folded ones are there
  return { box, showTask };
}

// Null once main has let the task go on, else why it did not.
const resumeIn = (projectId: string): Acts['resume'] => async ({ no }) => {
  try {
    const answer = await window.agentrix.resumeTask(projectId, no!);
    return answer.ok ? null : answer.error;
  } catch (error) { return error instanceof Error ? error.message : String(error); }
};

// The one result that is open. fresh: it was new as it was opened, and stays among the new ones until it is closed.
function useResult(project: Project, box: { current: HTMLElement | null }, showTask: Acts['showTask']) {
  const [opened, setOpened] = useState<{ key: string | number; fresh: boolean } | null>(null), focus = useRef<string | number | null>(null), { isNew, look } = useSeenResults(project);
  const isOpen = (task: ShownTask) => opened?.key === keyOf(task), close = () => { focus.current = opened?.key ?? null; setOpened(null); };
  const openResult: Acts['openResult'] = (task, stay = false) => {
    if (isOpen(task)) { close(); return; }
    setOpened({ key: keyOf(task), fresh: isNew(task) });
    look(task);
    if (stay) focus.current = keyOf(task); else if (task.asks || task.letter) showTask(task);
  };
  // The button pressed may be gone: the focus goes to the task's title. One that was new stands with the earlier ones once closed: while they are folded, to their button.
  useEffect(() => {
    // Grown to a card low in the column it would be cut by the foot.
    if (opened) box.current?.querySelector<HTMLElement>(`[data-task="${opened.key}"]`)?.scrollIntoView({ block: 'nearest' });
    if (focus.current === null) return;
    const row = box.current?.querySelector<HTMLElement>(`[data-task="${focus.current}"] .work-go`) ?? box.current?.querySelector<HTMLElement>('.work-fold');
    focus.current = null;
    row?.focus();
  }, [opened]); // eslint-disable-line react-hooks/exhaustive-deps -- the box is a ref
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !opened || event.defaultPrevented) return;
    event.preventDefault(); event.stopPropagation();
    close();
  };
  return { isOpen, isNew: (task: ShownTask) => isNew(task) || isOpen(task) && !!opened?.fresh, openResult, onKeyDown };
}

// previewOpen's way back is onShowRoom's: a file over the conversation closes first, asking about unsaved edits.
export function ManagerWorkPanel({ project, language, onShowRoom }: { project: Project; language: string; onShowRoom: () => Promise<boolean> }) {
  const [earlier, setEarlier] = useState(false), [allNext, setAllNext] = useState(false), names = useSeatNames(project.id);
  const acts = useRef<Acts>(null!);
  const manager = project.terminals.find(({ id }) => id === positionPanes(project)?.manager), info = useDirectorySeats(project.id, manager?.id);
  const { held, openPart, dialog } = useParts(project, info);
  const { box, showTask } = useWays(project, onShowRoom, earlier && allNext, () => { setEarlier(true); setAllNext(true); });
  const { isOpen, isNew, openResult, onKeyDown } = useResult(project, box, showTask);
  acts.current = { showTask, openPart, openResult, resume: resumeIn(project.id) };
  const { needs, under, waiting, ended } = groupsOf(rowsOf(project.work, held, managerState(project) ?? 'idle', manager, positionStates(project)?.researcher));
  const fresh = ended.filter(({ task }) => isNew(task)), old = ended.filter(row => !fresh.includes(row)), calm = !needs.length && !under.length;
  const starts = under.flatMap(({ task, mark }) => mark === 'working' ? startOf(task) ?? [] : []), more = waiting.length - MOST_NEXT;
  const list = (rows: readonly WorkRow[], place?: 'new' | 'earlier') => <ul className="work-list">{rows.map((row, index) =>
    <TaskRow key={keyOf(row.task)} {...row} place={place === 'new' && calm && !index ? 'first' : place} opened={!!place && isOpen(row.task)} projectId={project.id}
      acts={acts} names={names} language={language} />)}</ul>;
  const head = (name: string, beside?: ReactNode) => <div className="work-group"><h3>{t(name)}</h3>{beside}</div>;
  return <div className="team-directory"><section ref={box} className="team-directory-members work-column" aria-label={t('任务')} onKeyDown={onKeyDown}>
    <HeldWork project={project} />
    {!project.work?.tasks.length && <p className="work-empty">{t('还没有任务。把想改的告诉研究员，它交给工程经理的任务和进度会显示在这里。')}</p>}
    {needs.length > 0 && <>{head('需要你')}{list(needs)}</>}
    {under.length > 0 && <>{head(underWord(under), starts.length > 0 && <span className="work-clock"><Clock size={14} aria-hidden="true" /><Elapsed since={Math.min(...starts)} /></span>)}
      {list(under)}</>}
    {waiting.length > 0 && <>{head('接下来')}{list(allNext ? waiting : waiting.slice(0, MOST_NEXT))}
      {more > 0 && <button type="button" className="work-more" aria-expanded={allNext} onClick={() => setAllNext(!allNext)}>{allNext ? t('收起') : t('还有 {count} 条', { count: more })}</button>}</>}
    {fresh.length > 0 && <>{head('新结果', <small>{fresh.length}</small>)}{list(fresh, 'new')}</>}
    {old.length > 0 && <div className="work-earlier">
      <button type="button" className="work-fold" aria-expanded={earlier} onClick={() => setEarlier(!earlier)}><CaretRight size={18} aria-hidden="true" />
      {t('更早')} <small>{old.length}</small></button>{earlier && list(old, 'earlier')}</div>}
  </section>{dialog}</div>;
}
