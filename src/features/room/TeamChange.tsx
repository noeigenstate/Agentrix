// A change the lead made to the project's team (edit_team), as one quiet line of the conversation: who did what to which role, with the model it runs and
// what it may change; two positions joined into one lead name nobody. One the owner can take back has 撤销; one that gives a role wider access waits in the warning colour for 允许 or 不允许. The answer
// goes to main, whose update of the same entry changes the line.
import { useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { UserGear } from '@phosphor-icons/react';
import type { TeamChangeAnswer, TeamChangeBlock } from '../../shared/room-types.ts';
import { t } from '../../shared/i18n';
import { routingModelName } from '../../shared/routing-command.ts';
import './team-change.css';

type Action = TeamChangeBlock['action'];
const MADE: Record<Action, string> = { create: '{lead} 新建了角色 {name}', change: '{lead} 修改了角色 {name}', enable: '{lead} 启用了角色 {name}',
  disable: '{lead} 停用了角色 {name}', remove: '{lead} 移除了角色 {name}', split_lead: '{lead} 分成了研究员和工程经理', join_leads: '已合回一个总指挥', discussion: '{lead} 改了讨论的设置' };
const WANTED: Record<Action, string> = { create: '{lead} 想新建角色 {name}', change: '{lead} 想修改角色 {name}', enable: '{lead} 想启用角色 {name}',
  disable: '{lead} 想停用角色 {name}', remove: '{lead} 想移除角色 {name}', split_lead: '{lead} 想分成研究员和工程经理', join_leads: '{lead} 想合回一个总指挥', discussion: '{lead} 想改讨论的设置' };
const ACCESS: Record<TeamChangeBlock['access'], string> = { read: '只读', scoped: '可改指定范围', all: '可改全部' };
const ENDED: Partial<Record<TeamChangeBlock['state'], string>> = { undone: '已撤销这次改动', declined: '你没有允许', failed: '没有成功' };
const ANSWERS: Record<TeamChangeAnswer, string> = { undo: '撤销', allow: '允许', decline: '不允许' };

// The line's words. The model and access are told while they say something of the role: not of one switched off, removed, or left as it was, nor of
// the lead split into two positions or joined, nor of the setting of discussions.
function changeWords({ action, state, model, access, reason }: TeamChangeBlock, lead: string, name: string) {
  const made = state === 'done' || state === 'undone', ended = ENDED[state], gone = ['disable', 'remove', 'split_lead', 'join_leads', 'discussion'].includes(action);
  return [t((made ? MADE : WANTED)[action], { lead, name }), ...(ended ? [t(ended), reason] : gone ? [] : [model && routingModelName(model), t(ACCESS[access])])]
    .filter(Boolean).join(' · ');
}

// The owner's answer: held from the click until main refuses it or its update of the line comes, so none goes out twice. What was said of one state of the
// change is not said of the next. The button the focus was on gives it back, or the line takes it once that button is gone.
function useAnswer(projectId: string, terminalId: string, { changeId, state }: TeamChangeBlock) {
  const [sent, setSent] = useState<{ state: string; error: string | null } | null>(null);
  const line = useRef<HTMLSpanElement>(null), clicked = useRef<HTMLElement | null>(null);
  const now = sent?.state === state ? sent : null, held = !!now && now.error === null;
  useLayoutEffect(() => {
    const button = clicked.current;
    if (held || !button) return;
    clicked.current = null;
    if (document.activeElement === document.body) (button.isConnected ? button : line.current)?.focus();
  }, [held, state]);
  const answer = async (choice: TeamChangeAnswer, button: HTMLElement) => {
    clicked.current = button;
    setSent({ state, error: null });
    const told = await window.agentrix.answerTeamChange(projectId, terminalId, changeId, choice).catch(() => null);
    if (!told?.ok) setSent({ state, error: told?.error || t('没能送出你的回答，请重试。') });
  };
  return { held, error: now?.error ?? null, line, answer };
}

export function TeamChange({ change, name, lead, projectId, terminalId }: {
  change: TeamChangeBlock; name: string; lead: string; projectId: string; terminalId: string;
}) {
  const id = useId(), { held, error, line, answer } = useAnswer(projectId, terminalId, change), asking = change.state === 'asking';
  const choices: TeamChangeAnswer[] = asking ? ['allow', 'decline'] : change.state === 'done' && change.undoable ? ['undo'] : [];
  return <div className="room-wake-row"><span className={`room-wake-mark${asking ? ' room-team-asks' : ''}`} aria-hidden="true"><UserGear size={14} /></span>
    <div className={`room-wake room-team${asking ? ' is-asking' : ''}`} role="group" aria-labelledby={id}>
      <span ref={line} id={id} className="room-team-words" role="status" tabIndex={-1}>{changeWords(change, lead, name)}</span>
      {choices.length > 0 && <span className="room-team-answers">{choices.map(choice => <button key={choice} type="button" disabled={held}
        className={`press-settled ${asking ? 'button small' : 'room-wake-open'}`} onClick={(event: MouseEvent<HTMLElement>) => answer(choice, event.currentTarget)}>{t(ANSWERS[choice])}</button>)}</span>}
      {error && <span className="room-team-error" role="alert">{error}</span>}
    </div>
  </div>;
}
