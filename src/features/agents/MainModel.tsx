import { useEffect, useState, type ReactNode } from 'react';
import { CheckCircle, Circle, WarningCircle } from '@phosphor-icons/react';
import type { ProjectTerminal, SeatsInfo } from '../../shared/types';
import { currentLanguage, t } from '../../shared/i18n';
import { modelLabel, modelName } from '../../shared/model-name';
import { useNow, wakeAt } from '../../shared/useNow';
import { adapterOf } from '../../../electron/features/cli-adapters/registry.mjs';
import { resolveSwitch, useNativeEntry } from '../native-session/native-store.ts';
import { actionText } from './action-text';
import { CALL_STATES, ModelHead, TaskList, taskRow } from './AgentCalls';
import { resetTime } from './Metric';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { routedLead } from '../../shared/lead-routing-notices.ts';
import { leadState } from './lead-state.ts';

const agentLabel = (agent: ProjectTerminal['agent']) => adapterOf(agent ?? 'codex')?.manifest.label ?? agent ?? 'codex';
// A terminal's last worked prompt supplies its finished row when the Agent tab reopens.
const workedPrompts = new Map<string, { session: string | null; summary: string; text: string }>();
export function useMainTurn(terminal: ProjectTerminal | undefined) {
  if (!terminal?.cliActive) return null;
  const cli = leadState(terminal);
  const activity = cli.waiting ? 'waiting' : cli.working ? 'working' : terminal.mainTurn?.state ?? terminal.codexActivity;
  const prompts = terminal.prompts || [], working = prompts.find(prompt => prompt.state === 'working');
  const source = terminal.mainTurn?.background, background = activity === 'working' ? source : null;
  const summary = source ? t('处理后台结果：{summary}', { summary: source.summary }) + (source.count > 1 ? t(' 等 {count} 项', { count: source.count }) : '') : '';
  const current = source ? { session: terminal.sessionId, summary, text: source.text }
    : working ? { session: terminal.sessionId, summary: working.summary, text: working.text } : null;
  if (activity === 'working') { if (current) workedPrompts.set(terminal.id, current); else workedPrompts.delete(terminal.id); }
  const last = source ? current : workedPrompts.get(terminal.id);
  const ended = !prompts.length && (activity === 'complete' || activity === 'interrupted') && last?.session === terminal.sessionId ? last : null;
  return { terminal, cli, activity, prompts, working, background, summary, ended };
}

// The routing the conversation was started under and the one saved now, for the heading and the lead's chosen model.
function useSeats(terminalId: string | undefined, sessionId: string | null | undefined) {
  const [info, setInfo] = useState<SeatsInfo | null>(null);
  // A new session of the same terminal keeps the last answer until its own comes, so a switch never blanks the heading.
  useEffect(() => setInfo(null), [terminalId]);
  useEffect(() => {
    const api = typeof window === 'undefined' ? undefined : window.agentrix;
    if (!terminalId || !api?.routingSeats) return;
    let active = true, request = 0;
    const load = () => {
      const mine = ++request;
      void api.routingSeats(null, terminalId).then(
        next => { if (active && request === mine) setInfo(next); },
        () => { if (active && request === mine) setInfo(null); },
      );
    };
    load();
    const off = api.onRouting?.(load);
    return () => { active = false; off?.(); };
  }, [terminalId, sessionId]);
  return info;
}

// "opus" names whichever Opus runs; a full id names one model.
function sameModel(chosen: string, actual: string) {
  const a = chosen.toLowerCase(), b = actual.toLowerCase();
  return a === b || modelName(chosen).toLowerCase() === modelName(actual).toLowerCase() || /^[a-z]+$/.test(a) && b.split(/[-\s]/).includes(a);
}

// What the lead still has to change to, said the same by both of the Agent tab's views of it; null when it runs what was chosen. The conversation's
// own events tell a switch before main's next terminal state does, but its end counts only with the terminal's: until then the old name is on show.
export function useLeadSwitch(terminal: ProjectTerminal | undefined, seats: SeatsInfo | null) {
  const entry = useNativeEntry(terminal?.id ?? '');
  if (!terminal?.cliActive) return null;
  const agent = terminal.agent ?? 'codex', actual = terminal.agentUsage?.model, { seat, moved } = routedLead(seats, agent);
  const label = (model: string) => modelLabel(seats?.catalog ?? [], model);
  if (moved) {
    const own = terminal.switchState, told = entry ? resolveSwitch(own, entry) : own, change = told?.phase === 'stable' ? own : told;
    if (!change || change.phase === 'stable' || change.phase === 'rolling-back' || change.fromAgent !== agent || change.toAgent !== moved.agent) return null;
    const target = [agentLabel(moved.agent), moved.seat && label(moved.seat.model)].filter(Boolean).join(' · ');
    return change.phase === 'preparing' || change.phase === 'switching' ? t('正在切换到 {model}', { model: target })
      : t('总指挥已改为 {target}，空闲后切换', { target });
  }
  if (!seat || !actual || terminal.nativeMode === 'agy-acp' || sameModel(seat.model, actual)) return null;
  return t('正在切换到 {model}', { model: label(seat.model) });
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
  const switching = useLeadSwitch(terminal, seats);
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
      <span className="activity-row-icon"><WarningCircle size={14} /></span><p>{cli.message || t('等待你确认')}</p><span />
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
    const active = prompt.state === 'working' && activity === 'working', waiting = prompt === working && activity === 'waiting';
    return task(active ? CALL_STATES.running.icon : <Circle size={14} aria-hidden="true" />, active ? 'is-working' : waiting ? 'is-idle' : 'is-queued',
      t(active ? '处理中' : waiting ? '等待你确认' : prompt.state === 'delivered' ? '已送达' : held), prompt.summary, prompt.text, prompt.at ? elapsedClock(now - prompt.at) : '', prompt.id);
  }
  return <section className="activity-card activity-main agent-team-group" aria-label={t('主模型')}>
    <h4>{seats?.conductor === false ? t('主模型') : currentLanguage() === 'en' ? t('Agent 面板 · 总指挥') : '总指挥'}</h4>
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
          activity === 'complete' ? 'is-done' : 'is-idle', state, ended.summary, ended.text,
          activity === 'complete' && endedAt ? resetTime(endedAt) : '')
        : <li className="is-idle"><span className="activity-row-icon">{failedEnd ? <WarningCircle size={14} aria-hidden="true" />
          : <Circle size={14} aria-hidden="true" />}</span><p>{state}</p><span /></li>)}
    </TaskList>
  </section>;
}
