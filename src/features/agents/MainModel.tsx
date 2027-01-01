import { useEffect, useState, type ReactNode } from 'react';
import { CheckCircle, Circle, WarningCircle } from '@phosphor-icons/react';
import type { FastMode, ProjectTerminal, SeatsInfo } from '../../shared/types';
import { currentLanguage, t } from '../../shared/i18n';
import { modelLabel, modelName } from '../../shared/model-name';
import { useNow, wakeAt } from '../../shared/useNow';
import { adapterOf } from '../../../electron/features/cli-adapters/registry.mjs';
import { resolveSwitch, useNativeEntry } from '../native-session/native-store.ts';
import { actionText } from './action-text';
import { CALL_STATES, ModelHead, effortWord, TaskList, taskRow } from './AgentCalls';
import { resetTime } from './Metric';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { splitNotes, summaryShown } from '../../shared/message-notes.ts';
import { routedLead } from '../../shared/lead-routing-notices.ts';
import { leadState } from './lead-state.ts';
import { paneWait, requestWait, WAIT_WORDS } from '../../shared/wait-words.ts';
import { followSeats } from './routing-store.ts';

const agentLabel = (agent: ProjectTerminal['agent']) => adapterOf(agent ?? 'codex')?.manifest.label ?? agent ?? 'codex';
// A terminal's last worked prompt supplies its finished row when the Agent tab reopens. A closed terminal leaves its own behind,
// so only the most recently worked WORKED_KEPT terminals keep theirs.
type Worked = { session: string | null; summary: string; text: string };
const WORKED_KEPT = 32, workedPrompts = new Map<string, Worked>();
function rememberWorked(id: string, worked: Worked | null) {
  workedPrompts.delete(id);
  if (!worked) return;
  workedPrompts.set(id, worked);
  if (workedPrompts.size > WORKED_KEPT) workedPrompts.delete(workedPrompts.keys().next().value!);
}
export function useMainTurn(terminal: ProjectTerminal | undefined) {
  if (!terminal?.cliActive) return null;
  const own = leadState(terminal), asked = terminal.awaitingDecision;
  // A question to the owner outlives the round that asked it, and is then what the lead stands at: not a finished round.
  const cli = asked && !own.waiting && !own.working ? { waiting: true, working: false, message: asked.excerpt } : own;
  const activity = cli.waiting ? 'waiting' : cli.working ? 'working' : terminal.mainTurn?.state ?? terminal.codexActivity;
  const prompts = terminal.prompts || [], working = prompts.find(prompt => prompt.state === 'working');
  const source = terminal.mainTurn?.background, background = activity === 'working' ? source : null;
  const summary = source ? t('处理后台结果：{summary}', { summary: summaryShown(source.summary, t) }) + (source.count > 1 ? t(' 等 {count} 项', { count: source.count }) : '') : '';
  const current = source ? { session: terminal.sessionId, summary, text: source.text }
    : working ? { session: terminal.sessionId, summary: working.summary, text: working.text } : null;
  if (activity === 'working') rememberWorked(terminal.id, current);
  const last = source ? current : workedPrompts.get(terminal.id);
  const ended = !prompts.length && (activity === 'complete' || activity === 'interrupted') && last?.session === terminal.sessionId ? last : null;
  return { terminal, cli, activity, prompts, working, background, summary, ended };
}

// The word of what a lead that waits for the owner waits with.
export function useLeadWait(terminal: ProjectTerminal | undefined) {
  const asks = requestWait(useNativeEntry(terminal?.id ?? '')?.model?.requests) === 'question';
  return WAIT_WORDS[terminal && paneWait(terminal, '', asks) || 'permission'];
}

// The routing the conversation was started under and the one saved now, for the heading and the lead's chosen model.
function useSeats(terminalId: string | undefined, sessionId: string | null | undefined) {
  const [info, setInfo] = useState<SeatsInfo | null>(null);
  // A new session of the same terminal keeps the last answer until its own comes, so a switch never blanks the heading.
  useEffect(() => setInfo(null), [terminalId]);
  useEffect(() => terminalId ? followSeats(null, terminalId, setInfo) : undefined, [terminalId, sessionId]);
  return info;
}

// "opus" names whichever Opus runs; a full id names one model.
function sameModel(chosen: string, actual: string) {
  const a = chosen.toLowerCase(), b = actual.toLowerCase();
  return a === b || modelName(chosen).toLowerCase() === modelName(actual).toLowerCase() || /^[a-z]+$/.test(a) && b.split(/[-\s]/).includes(a);
}

// fast-mode.ts's one form of a fast setting and its word, written here because the Agent tab's boundary does not list that file.
const fastForm = (fast: FastMode | null | undefined) => fast === 'ultrafast' ? fast : fast === true;
const fastSaid = (fast: FastMode | null | undefined) => t(fast === 'ultrafast' ? '极速' : fast === true ? '快速' : '普通');
type Values = { model: string | null; effort: string | null; fast: FastMode | null };
type Shown = { effort: boolean; fast: boolean };

// The model is always named; an effort or fast setting only where it changes.
function settingWords(values: Values, shown: Shown, label: (model: string) => string, agent?: string) {
  return [agent, values.model && label(values.model), shown.effort && effortWord(values.effort), shown.fast && fastSaid(values.fast)].filter(Boolean).join(' · ');
}

// What the lead still has to change to, said the same by both of the Agent tab's views of it; null when it runs what was chosen. The conversation's
// own events tell a switch before main's next terminal state does, but its end counts only with the terminal's: until then the old name is on show.
// What runs is the session's own report (its settings, and the model its replies came from); every managed CLI is read the same way.
export function useLeadSwitch(terminal: ProjectTerminal | undefined, seats: SeatsInfo | null) {
  const entry = useNativeEntry(terminal?.id ?? '');
  // Until its routing is read the lead has no seat to be on its way to.
  if (!terminal?.cliActive || !seats) return null;
  const agent = terminal.agent ?? 'codex', settings = terminal.agentSettings;
  const blockedLead = seats.leadAgent === null && Boolean(seats.effective?.[seats.lead]);
  const { seat, moved } = blockedLead ? { seat: null, moved: null } : routedLead(seats, agent);
  const label = (model: string) => modelLabel(seats.catalog ?? [], model);
  const models = [settings?.model, terminal.agentUsage?.model].filter((model): model is string => !!model);
  const now: Values = { model: terminal.agentUsage?.model || settings?.model || null, effort: settings?.effort ?? null, fast: settings?.fast ?? null };
  const own = terminal.switchState, told = entry ? resolveSwitch(own, entry) : own, change = told?.phase === 'stable' ? own : told;
  const to = change?.toAgent ?? agent, saved = moved ? moved.seat : seat;
  // A change from another CLI, or to one the saved seat no longer names, is not this lead's.
  const mine = change && (!change.fromAgent || change.fromAgent === agent) && to === (moved?.agent ?? agent) ? change : null;
  // A switch in flight names its own target; once over, what was saved is the target again.
  const live = mine?.phase !== 'stable' ? mine : null;
  const target: Values = { model: live?.toModel || saved?.model || null, effort: live?.toEffort || saved?.effort || null,
    fast: live?.toFast ?? saved?.fast ?? null };
  const differs = {
    model: !!target.model && models.length > 0 && !models.some(model => sameModel(target.model!, model)),
    effort: !!target.effort && !!now.effort && target.effort !== now.effort,
    fast: target.fast != null && now.fast != null && fastForm(target.fast) !== fastForm(now.fast),
  };
  const other = to !== agent ? agentLabel(to) : undefined;
  const words = (shown: Shown) => settingWords(target, shown, label, other);
  if (live?.phase === 'rolling-back') return null;
  if (live) {
    // A setting main's switch names is a change unless the session is known to run it already.
    const shown = { effort: differs.effort || live.toEffort != null && !now.effort, fast: differs.fast || live.toFast != null && now.fast == null };
    const key = live.phase === 'preparing' || live.phase === 'switching' ? '正在切换到 {model}'
      : live.phase === 'awaiting-choice' ? '等你确认后切换到 {model}' : '正在停止并切换到 {model}';
    return t(key, { model: words(shown) });
  }
  if (!moved && !differs.model && !differs.effort && !differs.fast) return null;
  if (mine?.outcome === 'failed') {
    const current = settingWords(now, differs, label, other && agentLabel(agent));
    return t('没能切换到 {target}，仍在用 {current}', { target: words(differs), current });
  }
  // A switch that is over is not under way: where the CLI runs other than was saved, the session's own word on it is told, if it gave one.
  if (mine?.outcome) {
    const told = entry?.model.routingNotice ?? entry?.model.speedNotice;
    return told ? t(told.text) : null;
  }
  // A lead moved to another CLI by hand has no switch to tell; the same CLI's own differs from what was saved until its switch lands.
  return moved ? null : t('正在切换到 {model}', { model: words(differs) });
}

export function MainModelGroup({ terminal }: { terminal: ProjectTerminal | undefined }) {
  const turn = useMainTurn(terminal);
  const seats = useSeats(terminal?.cliActive ? terminal.id : undefined, terminal?.sessionId);
  return turn && <MainModel turn={turn} seats={seats} />;
}

export function MainModel({ turn, seats = null }: { turn: NonNullable<ReturnType<typeof useMainTurn>>; seats?: SeatsInfo | null }) {
  const { terminal, cli, activity, prompts, working, background, summary, ended } = turn;
  const usage = terminal.agentUsage, settings = terminal.agentSettings, agent = agentLabel(terminal.agent);
  const actual = usage?.model || null, configured = settings?.model || null, model = actual ?? configured, name = model ? modelName(model) : agent;
  const title = [[agent, usage?.provider, model && name].filter(Boolean).join(' / '),
    actual && configured && actual !== configured && t('设置为 {configured}，实际回复来自 {actual}', { configured: modelName(configured), actual: name })].filter(Boolean).join('\n');
  // Only the prompts and the background command count up; an idle Orchestrator holds no clock.
  const live = prompts.length > 0 || !!background, now = useNow(Date.now, live);
  // Only a round that ended has a time: a conversation with no round yet (main's turn without a record) tells no end at all.
  const unknownEnd = activity === 'unknown' && terminal.mainTurn?.state === 'unknown' && !!terminal.mainTurn.updatedAt;
  // Native turns distinguish a failure from an interruption only for their own runtime session.
  const native = useNativeEntry(terminal.id)?.model;
  const failedEnd = activity === 'interrupted' && !!terminal.nativeRuntimeSessionId
    && native?.identity?.runtimeSessionId === terminal.nativeRuntimeSessionId && native.turn.status === 'failed';
  const switching = useLeadSwitch(terminal, seats), waits = useLeadWait(terminal);
  const action = terminal.action, running = !!action && !action.done && activity === 'working';
  // A round with no time (null, or 0 from an older main) falls back to the last completion.
  const endedAt = terminal.mainTurn?.updatedAt || terminal.lastCompletedAt || null;
  // The finished round's time is written without its date while it is today's: at midnight the row draws itself again to add the date.
  const midnight = !live && activity === 'complete' && ended && endedAt ? new Date().setHours(24, 0, 0, 0) : null, [woken, wake] = useState(0);
  useEffect(() => wakeAt(midnight, () => wake(count => count + 1)), [midnight, woken]);
  const state = activity === 'working' ? t('正在处理') : activity === 'complete' ? t('本轮已完成') : activity === 'ready' ? t('已就绪')
    : unknownEnd ? t('本轮已结束，完成状态未知。') : failedEnd ? t('失败') : t('已中断');
  const step = running && <li key="step" className="is-step" title={action.detail || action.target}>
    <span className="activity-row-icon">{CALL_STATES.running.icon}</span><p><span className="activity-call-role">{t('正在')}</span>{actionText(action)}</p><span />
  </li>;
  const task = (icon: ReactNode, className: string, word: string, summary: string, text: string, time: string, key = className) =>
    taskRow({ key, icon, className, word, subject: summary, title: `${text}\n${word}${time ? ` · ${time}` : ''}`, time });
  // A message the CLI already has is delivered (it reads it at its next pause); only one Agentrix still holds waits in line.
  // Antigravity cannot take a message mid-turn, so its held ones go when the turn ends.
  const held = terminal.nativeMode === 'agy-acp' ? '本轮结束后发出' : '排队中';
  const rows = [
    cli.waiting && <li key="waiting" className="is-idle" role="status">
      <span className="activity-row-icon"><WarningCircle size={14} /></span>
      <p>{(terminal.needsInput == null || !cli.message) && <span className="activity-call-role">{t(waits)}</span>}{cli.message}</p><span />
    </li>,
    background && task(CALL_STATES.running.icon, 'is-working', '', summary, background.text, elapsedClock(now - background.at)),
    activity === 'working' && !working && !background && task(CALL_STATES.running.icon, 'is-working',
      running ? t('正在') : '', running ? actionText(action) : state, running ? action.detail || action.target : state, ''),
    ...prompts.filter(prompt => prompt.state === 'working').flatMap(prompt =>
      prompt === working && !background && step ? [promptTask(prompt), step] : [promptTask(prompt)]),
    background && step,
    ...prompts.filter(prompt => prompt.state !== 'working').sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).map(promptTask),
  ].filter(Boolean);
  function promptTask(prompt: (typeof prompts)[number]) {
    const summary = summaryShown(prompt.summary, t);
    const active = prompt.state === 'working' && activity === 'working', waiting = prompt === working && activity === 'waiting';
    return task(active ? CALL_STATES.running.icon : <Circle size={14} aria-hidden="true" />, active ? 'is-working' : waiting ? 'is-idle' : 'is-queued',
      t(active ? '处理中' : waiting ? waits : prompt.state === 'delivered' ? '已送达' : held), summary, splitNotes(prompt.text).text || summary, prompt.at ? elapsedClock(now - prompt.at) : '', prompt.id);
  }
  return <section className="activity-card activity-main agent-team-group" aria-label={t('主模型')}>
    <h4>{seats?.conductor === false ? t('主模型') : currentLanguage() === 'en' ? t('Agent 面板 · 总指挥') : t('总指挥')}</h4>
    <ul className="activity-call-rows">
      <ModelHead agent={agent} name={name} effort={settings?.effort} fast={settings?.fast} ultracode={settings?.ultracode}
        provider={usage?.provider} title={title} rate={usage?.rate} />
      {!model && <li className="activity-call-note"><span /><p>{t('第一次回复后显示模型。')}</p><span /></li>}
      {switching && <li className="activity-call-note" role="status"><span /><p>{switching}</p><span /></li>}
    </ul>
    <TaskList rows={rows} foldKey={terminal.sessionId ?? terminal.id} label={t('提示')}>
      {!prompts.length && !background && (activity === 'ready' || unknownEnd) && <li className="is-idle">
        <span className="activity-row-icon"><Circle size={14} aria-hidden="true" /></span><p>{state}</p><span />
      </li>}
      {!prompts.length && !background && (activity === 'complete' || activity === 'interrupted') && (ended
        ? task(activity === 'complete' ? <CheckCircle size={14} weight="fill" aria-hidden="true" />
          : failedEnd ? <WarningCircle size={14} aria-hidden="true" /> : <Circle size={14} aria-hidden="true" />,
          activity === 'complete' ? 'is-done' : 'is-idle', state, summaryShown(ended.summary, t), splitNotes(ended.text).text || summaryShown(ended.summary, t),
          activity === 'complete' && endedAt ? resetTime(endedAt) : '')
        : <li className="is-idle"><span className="activity-row-icon">{failedEnd ? <WarningCircle size={14} aria-hidden="true" />
          : <Circle size={14} aria-hidden="true" />}</span><p>{state}</p><span /></li>)}
    </TaskList>
  </section>;
}
