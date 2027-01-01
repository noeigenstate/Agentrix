// The manager at the foot of the column, under each of its tabs: who it is, what it does and since when, and the column's only Stop, there while any of its
// work runs. A click shows its conversation. What it has to say beyond a word stands above.
import { useSyncExternalStore } from 'react';
import { Pause, Stop } from '@phosphor-icons/react';
import { showPosition } from '../terminal/active-terminal';
import { positionShown, watchPicks } from '../terminal/position-shown.ts';
import { useNativeEntry } from '../native-session/native-store.ts';
import { errorWords } from '../native-session/native-words.ts';
import { brandIconOf } from '../agents/AgentBrandIcon';
import { useLeadSwitch, useMainTurn } from '../agents/MainModel';
import { closeSplit, getSplits, splitsOf } from '../agents/subagent-splits.ts';
import { leadPresence, useDirectorySeats } from '../agents/team-directory.ts';
import { t } from '../../shared/i18n';
import { offlineWords } from '../../shared/member-state.ts';
import { useManagerStop } from '../../shared/position-bar.ts';
import { positionPanes, POSITION_NAMES } from '../../shared/position-panes.ts';
import { managerState, positionWord, type PositionState } from '../../shared/position-state.ts';
import { resourceWords } from '../../shared/project-state.ts';
import { knownTime } from '../../shared/time.ts';
import type { Project, ProjectTerminal } from '../../shared/types';
import { requestWait } from '../../shared/wait-words.ts';
import { Elapsed } from './TaskRows';
import './manager-work.css';

/** Shows the conversation of a position, whatever covers it. false: the owner keeps the file that does. */
export async function showTalk(project: Project, position: 'researcher' | 'manager', onShowRoom: () => Promise<boolean>) {
  if (!await onShowRoom()) return false;
  for (const { id } of project.terminals) for (const split of splitsOf(getSplits(), id)) closeSplit(split.terminalId, split.callId);
  showPosition(project.id, position);
  return true;
}

// What the manager has to say beyond its state's word. An error main gives only as a code (sdk_startup_failed) is told in words by the conversation.
function saidOf(state: PositionState, terminal: ProjectTerminal | undefined, asked: string | undefined) {
  if (state === 'decide') return asked || terminal?.awaitingDecision?.excerpt;
  if (state === 'memory') return terminal?.waitingFor && resourceWords(terminal.waitingFor, t);
  return state === 'error' && terminal?.error && !/^[a-z]+(?:_[a-z0-9]+)+$/.test(terminal.error) ? t(terminal.error) : null;
}

// Its Stop is the one of the bar in its conversation. since: when the round of its own session began, while that works. asks: whether that waits with a question.
function useStop(project: Project, terminal: ProjectTerminal | undefined) {
  const model = useNativeEntry(terminal?.id ?? '')?.model, session = model?.identity?.runtimeSessionId, at = model?.session?.state;
  const going = !!model && !!session && session === terminal?.nativeRuntimeSessionId
    && (model.turn.running || model.compacting || at === 'running' || at === 'stopping' || at === 'waiting');
  return { ...useManagerStop(project, going, errorWords), since: going ? model.round?.startedAt : null, asks: requestWait(model?.requests) === 'question' };
}

export function ManagerFoot({ project, onShowRoom }: { project: Project; language: string; onShowRoom: () => Promise<boolean> }) {
  const terminal = project.terminals.find(({ id }) => id === positionPanes(project)?.manager), info = useDirectorySeats(project.id, terminal?.id), state = managerState(project) ?? 'idle';
  const turn = useMainTurn(terminal), switching = useLeadSwitch(terminal, info), stop = useStop(project, terminal), presence = leadPresence(info);
  const showsIt = () => positionShown(project) === 'manager', shown = useSyncExternalStore(watchPicks, showsIt, showsIt), offline = state === 'idle' && presence?.state === 'offline';
  // A round a letter began has no message of its own to tell when it did.
  const since = state === 'working' ? knownTime(turn?.working?.at ?? turn?.background?.at ?? stop.since) : null;
  const word = t(offline ? '离线' : positionWord(state, project, terminal, stop.asks ? terminal?.id : ''));
  const said = offline ? offlineWords(presence, t) : saidOf(state, terminal, turn?.cli.message ?? undefined), Brand = brandIconOf(terminal?.agent ?? info?.leadAgent ?? 'claude');
  return <div className="work-foot">
    {said && said !== word && <p>{said}</p>}
    {switching && <p role="status">{switching}</p>}
    {stop.refused && <p className="is-refused" role="alert">{stop.refused}</p>}
    <div className={`work-manager is-${state}`}>
      <button type="button" className="work-manager-main" title={t('看它的对话（只能看）')} aria-current={shown || undefined} onClick={() => void showTalk(project, 'manager', onShowRoom)}>
        <Brand size={18} /><span className="work-manager-words"><b>{t(POSITION_NAMES.manager)}</b>
          <span className="work-manager-state">{state === 'stopped' ? <Pause size={14} weight="fill" aria-hidden="true" /> : <i aria-hidden="true" />}{word}
            {since !== null && <Elapsed since={since} />}</span></span>
      </button>
      {stop.works && <button type="button" className="button work-stop" title={t('停止工程经理')} aria-label={stop.asked ? t('正在停止') : t('停止工程经理')} aria-busy={stop.asked}
        onClick={() => void stop.press()}><Stop size={14} weight="fill" aria-hidden="true" />{stop.asked ? t('正在停止') : t('停止')}</button>}
    </div>
  </div>;
}
