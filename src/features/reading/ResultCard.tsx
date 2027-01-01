import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowCounterClockwise, ArrowsOutSimple, CaretDown, Check, CheckCircle, ChatCircle, CopySimple, DotsThree, DownloadSimple, FileText, PencilSimple, Question, Stop, TerminalWindow,
  XCircle } from '@phosphor-icons/react';
import type { ConversationEntry, OwnerDecision } from '../../shared/types';
import type { AgentProvider } from '../../shared/agent-events';
import { t } from '../../shared/i18n';
import { roleLines, rolePart, type RoleRuns, type SeatNames } from '../../shared/role-steps.ts';
import './result-card.css';
import { openLinkInPopup, showPopup } from '../files/file-popup';
import { stepTime } from './Timeline';
import { useNow } from '../../shared/useNow.ts';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { lacksPictures, resultActions, type LatestResult, type ResultAction, type RoundCheck, type RoundFacts } from './result-round';
import { PathText } from './PathText';
import { markdownTitle } from './markdown-escape';
import { onReaderScroll } from './message-menu.ts';
import { copyTold } from './useStickToBottom.ts';
import { isTypedCommand } from './pending-prompts.ts';
import { revealDecision } from '../../shared/owner-mention.ts';
import { DecisionWord } from '../../shared/wait-words.ts';

const MENU_WIDTH = 224, MENU_GAP = 4, EDGE = 8;
// The slash command a line runs ("/effort" of "/effort high"), or '' for anything else.
const commandOf = (text: string) => isTypedCommand(text.trim()) && text.trim().startsWith('/') ? text.trim().split(/\s/, 1)[0] : '';

// The ··· menu: what can be copied out of this round, and the terminal for one that failed. Never a way to mark the
// round done: completion comes from the agent's own end of round.
type Copy = (text: string) => void;
function useCopied(onError: (message: string) => void): [boolean, Copy] {
  const [copied, setCopied] = useState(false), place = useRef(null);
  return [copied, text => copyTold(place, text, setCopied, onError)];
}

function CopyAnswer({ text, onError }: { text: string; onError: (message: string) => void }) {
  const [copied, copy] = useCopied(onError), idle = t(ACTIONS.copy.label), label = copied ? t('已复制') : idle;
  return <button type="button" className="result-button" title={label} aria-label={label} onClick={() => copy(text)}>{copied ? <Check size={16} /> : ACTIONS.copy.icon}
    <span data-idle={copied ? idle : undefined}>{label}</span></button>;
}

function ResultMenu({ itemsOf, onError }: { itemsOf: (copy: Copy) => { icon: ReactNode; label: string; run: () => void }[]; onError: (message: string) => void }) {
  const [copied, copy] = useCopied(onError), items = itemsOf(copy), label = copied ? t('已复制') : t('更多');
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const close = () => { setPlace(null); trigger.current?.focus(); };
  const toggle = () => {
    if (place) return close();
    const box = trigger.current!.getBoundingClientRect();
    setPlace({ left: Math.max(EDGE, Math.min(box.right - MENU_WIDTH, innerWidth - MENU_WIDTH - EDGE)), top: box.bottom + MENU_GAP });
  };
  useEffect(() => {
    if (!place) return;
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const outside = (event: PointerEvent) => { const target = event.target as Node; if (!menu.current?.contains(target) && !trigger.current?.contains(target)) setPlace(null); };
    const away = () => setPlace(null);
    const stopScroll = onReaderScroll(() => menu.current, () => { setPlace(null); trigger.current?.focus({ preventScroll: true }); });
    document.addEventListener('pointerdown', outside, true); addEventListener('resize', away);
    return () => { stopScroll(); document.removeEventListener('pointerdown', outside, true); removeEventListener('resize', away); };
  }, [place !== null]);
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape' || event.key === 'Tab') return close();
    const buttons = [...menu.current!.querySelectorAll<HTMLElement>('[role="menuitem"]')], at = buttons.indexOf(document.activeElement as HTMLElement);
    const target = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: buttons.length - 1 }[event.key as 'ArrowDown'];
    if (target === undefined) return;
    event.preventDefault(); buttons[(target + buttons.length) % buttons.length].focus();
  };
  if (!items.length) return null;
  return <>
    <button type="button" ref={trigger} className="result-more" title={label} aria-label={label} aria-haspopup="menu" aria-expanded={place !== null} onClick={toggle}>
      {copied ? <Check size={16} /> : <DotsThree size={20} weight="bold" />}</button>
    {place && createPortal(<div ref={menu} className="dropdown result-menu" role="menu" tabIndex={-1} style={place} onKeyDown={onKeyDown}>
      {items.map(item => <button key={item.label} type="button" role="menuitem" onClick={() => { close(); item.run(); }}>{item.icon}{item.label}</button>)}
    </div>, document.body)}
  </>;
}

// The task's own name for the round, when it has one that is neither the owner's words nor a slash command: the quote already shows what was asked.
export function taskName(result: LatestResult, taskTitle: string | undefined) {
  const named = markdownTitle(taskTitle ?? '');
  return named && !commandOf(named) && named.toLowerCase() !== markdownTitle(result.request).toLowerCase() ? named : '';
}

// The latest round's end, in its speaker's name line: a finished round shows only when it ended, as every other message does; a failed or stopped one
// keeps a mark whose shape tells it without colour (a cross failed, a square stopped) and a word. Its tooltip says when it began and the task's own name.
export function ResultStatus({ result, taskTitle }: { result: LatestResult; taskTitle: string | undefined }) {
  const failed = result.kind === 'failed', stopped = failed && !result.failure, label = !failed ? t('已完成') : stopped ? t('已中断') : t('失败');
  const time = stepTime(result.endedAt), at = result.endedAt ? new Date(result.endedAt).toISOString() : undefined;
  const tip = [t('开始 {time}', { time: stepTime(result.startedAt) }), taskName(result, taskTitle)].filter(Boolean).join(' · ');
  if (!failed) return <span className="result-status is-done" role="status" aria-label={label} title={tip}><time dateTime={at}>{time}</time></span>;
  const Icon = stopped ? Stop : XCircle;
  return <span className={`result-status is-failed${stopped ? ' is-stopped' : ''}`} role="status" aria-label={label} title={tip}>
    <Icon size={16} weight="fill" className="result-state" aria-hidden="true" />
    <span className="result-when">{stopped ? t('{time} 中断', { time }) : t('{time} 失败', { time })}</span>
  </span>;
}

// The latest round while it runs, in the same place: a dot, and when it began.
export function RunningStatus({ at }: { at: number | null | undefined }) {
  return <span className="result-status is-running"><span className="reading-step-state is-running" aria-hidden="true" />
    <span className="result-when"><time dateTime={at ? new Date(at).toISOString() : undefined}>{stepTime(at)}</time><span className="result-since">{` ${t('开始 · 进行中')}`}</span></span></span>;
}

// Checks a round actually ran, a line each: what was run, and how it ended.
function CheckList({ checks }: { checks: readonly RoundCheck[] }) {
  return <ul className="result-list">{checks.map(check => <li key={check.id} className={check.failed ? 'is-failed' : check.unconfirmed ? 'is-unconfirmed' : 'is-passed'}>
    {check.failed ? <XCircle size={16} className="result-check" aria-hidden="true" />
      : check.unconfirmed ? <Question size={16} className="result-check" aria-hidden="true" />
      : <CheckCircle size={16} className="result-check" aria-hidden="true" />}
    <span className="result-check-name">{t(check.phrase)}<small><PathText text={check.target} /></small></span>
    <span className="result-state-text">{check.failed ? t('失败') : check.unconfirmed ? t('结果未能确认') : t('通过')}</span>
  </li>)}</ul>;
}

// Level 2 of a round that wrote files and closed on no answer: its checks. An answer has them behind its tags (ReplyFacts).
export function ResultChecks({ result }: { result: LatestResult }) {
  if (!result.checks.length) return null;
  return <div className="result-evidence"><div><p className="result-list-head">{t('验证')}</p><CheckList checks={result.checks} /></div></div>;
}

// The row of tags with an answer. press: what a tag of checks does, a button then.
function FactTags({ passed, failed, files = 0, press }: { passed: number; failed: number; files?: number; press?: ButtonHTMLAttributes<HTMLButtonElement> }) {
  const tag = (tone: string, text: string) => press ? <button type="button" className={`soft-tag is-${tone}`} {...press}>{text}<CaretDown size={12} aria-hidden="true" /></button>
    : <span className={`soft-tag is-${tone}`}>{text}</span>;
  return <div className="reading-facts">
    {passed > 0 && tag('done', t('{count} 项检查通过', { count: passed }))}
    {failed > 0 && tag('failed', t('{count} 项检查没通过', { count: failed }))}
    {files > 0 && <span className="soft-tag is-plain">{t('改了 {count} 个文件', { count: files })}</span>}
  </div>;
}

// What a round's steps prove, as the row of tags with its answer: nothing it did not do is said. The tags of its checks open the one list under the row;
// whether it is open is the caller's to keep, as the row may be drawn anew.
export function ReplyFacts({ facts, open, onToggle }: { facts: RoundFacts; open: boolean; onToggle: () => void }) {
  const list = useId(), { passed, failed, files, checks } = facts, shown = open && passed + failed > 0;
  return <>
    <FactTags passed={passed} failed={failed} files={files} press={{ 'aria-expanded': shown, 'aria-controls': shown ? list : undefined, onClick: onToggle }} />
    {shown && <div id={list} className="result-evidence"><CheckList checks={checks} /></div>}
  </>;
}

// The checks of a role's report as the same tags, by main's counts; one opens the member window, where the run's steps are. None: nothing is drawn.
export function CheckTags({ passed, failed, onOpen }: { passed: number; failed: number; onOpen?: (event: MouseEvent<HTMLElement>) => void }) {
  return passed + failed > 0 && <div className="reading-proof">
    <FactTags passed={passed} failed={failed} press={onOpen && { 'aria-haspopup': 'dialog', title: t('查看过程'), onClick: onOpen }} /></div>;
}

const ACTIONS: Record<ResultAction, { icon: ReactNode; label: string }> = {
  enlarge: { icon: <ArrowsOutSimple size={16} />, label: '查看大图' }, save: { icon: <DownloadSimple size={16} />, label: '保存图片' },
  open: { icon: <FileText size={16} />, label: '打开文件' }, continue: { icon: <PencilSimple size={16} />, label: '继续修改' },
  ask: { icon: <ChatCircle size={16} />, label: '继续追问' }, copy: { icon: <CopySimple size={16} />, label: '复制回答' },
  retry: { icon: <ArrowCounterClockwise size={16} />, label: '重试' },
};

// What the ··· menu copies out of a round, and the terminal for one that failed. A session with no terminal gives no onShowTerminal and no way to it.
function menuItems(result: LatestResult, copied: (text: string) => void, onShowTerminal?: () => void) {
  const item = (icon: ReactNode, label: string, run: () => void) => ({ icon, label, run }), copy = (text: string) => () => copied(text);
  return {
    picture: [result.picture?.prompt && item(<CopySimple size={16} />, t('复制提示词'), copy(result.picture.prompt)), item(<FileText size={16} />, t('复制图片路径'), copy(result.picture?.path ?? ''))],
    code: [result.reply && item(<CopySimple size={16} />, t('复制回答'), copy(result.reply)), item(<FileText size={16} />, t('复制改动文件路径'), copy(result.written.join('\n')))],
    text: [item(<CopySimple size={16} />, t('复制回答'), copy(result.reply))],
    failed: [result.failure && item(<CopySimple size={16} />, t('复制错误信息'), copy(result.failure)), onShowTerminal && item(<TerminalWindow size={16} />, t('在终端中查看'), onShowTerminal)],
  }[result.kind].flatMap(entry => entry ? [entry] : []);
}

// Level 3, under the result: quiet secondary buttons, icon-only (with a tooltip) when the row is narrow, and the ··· menu last, so what can be done with
// the answer is in one place.
export function ResultActions({ result, projectId, canSend, writes, onContinue, onRetry, onShowTerminal, onError }: {
  result: LatestResult; projectId: string; canSend: boolean; writes?: boolean;
  onContinue: (prefill?: string) => void; onRetry: () => void; onShowTerminal?: () => void; onError: (message: string) => void;
}) {
  const run: Record<Exclude<ResultAction, 'copy'>, () => void> = {
    enlarge: () => showPopup({ kind: 'image', projectId, path: result.picture!.path }),
    save: () => void window.agentrix.saveImageAs(result.picture!.path, projectId).then(saved => { if (!saved.ok) onError(saved.error); }),
    open: () => void openLinkInPopup(projectId, result.written[0], onError),
    continue: () => onContinue(result.kind === 'picture' ? t('在这张图的基础上：') : undefined),
    ask: () => onContinue(), retry: onRetry,
  };
  const why = (id: ResultAction) => id === 'retry' ? t('等当前回复结束后才能重试') : '';
  const actions = resultActions(result, { canSend, writes }), beside = new Set(actions.map(({ id }) => t(ACTIONS[id].label)));
  // Items that all stand beside it as buttons make no menu.
  const itemsOf = (copy: Copy) => { const items = menuItems(result, copy, onShowTerminal); return items.every(({ label }) => beside.has(label)) ? [] : items; };
  const row = <div className="result-actions" data-count={actions.length}>{actions.map(({ id, disabled }) => {
    if (id === 'copy') return <CopyAnswer key={id} text={result.reply} onError={onError} />;
    const label = t(ACTIONS[id].label);
    return <button key={id} type="button" className="result-button" disabled={disabled} title={disabled ? why(id) || label : label} aria-label={label} onClick={run[id]}>{ACTIONS[id].icon}<span>{label}</span></button>;
  })}<ResultMenu itemsOf={itemsOf} onError={onError} /></div>;
  return lacksPictures(result) ? <><p className="result-sub" role="note">{t('原图没有保留，不能直接重试。请重新附上原图后再发送。')}</p>{row}</> : row;
}

type ConversationEntryTool = NonNullable<ConversationEntry['tool']>;
// What a group of steps did, by kind, in the order the kinds first came: "读取 2 个文件 · 运行 1 条命令".
// A conductor role call is a part of its own (role), and so is a project record step (record), whichever kind its source gave it.
const GROUP_PARTS: Record<ConversationEntryTool['kind'] | 'role' | 'record', string> = {
  read: '读取 {count} 个文件', edit: '编辑 {count} 个文件', command: '运行 {count} 条命令', search: '搜索 {count} 处', web: '访问 {count} 个网页',
  skill: '使用 {count} 个技能', mcp: '调用 {count} 个外部工具', agent: '派出 {count} 个助手', other: '调用 {count} 个工具', role: '角色进展 {count} 条',
  record: '项目记录 {count} 条',
};
const NO_NAMES: SeatNames = new Map(), NO_RUNS: RoleRuns = new Map();
export function groupSummary(entries: readonly ConversationEntry[]) {
  const counts = new Map<keyof typeof GROUP_PARTS, number>();
  // An edit counts the files it changed (its target names them, "a、b"), a role step the lines it is drawn as (a wait tells each role), every other step once.
  for (const entry of entries) if (entry.tool) {
    const part = rolePart(entry.tool) ?? entry.tool.kind;
    const count = part === 'edit' ? Math.max(1, entry.tool.written?.length || entry.tool.target.split('、').filter(Boolean).length)
      : part === 'role' ? roleLines(entry.tool, NO_NAMES, NO_RUNS, t)?.length ?? 1 : 1;
    counts.set(part, (counts.get(part) || 0) + count);
  }
  return [...counts].map(([kind, count]) => t(GROUP_PARTS[kind], { count })).join(' · ');
}

// Where a generated picture will appear: a bar that keeps moving and the time so far, so a picture that takes
// half a minute does not look stuck. `paused`: its card is out of sight, so the count waits and catches up when it shows again.
// When each picture began to be drawn, by its step: the card is drawn again as the conversation grows.
const drawingSince = new Map<string, number>();
export function ImageProgress({ step, paused = false }: { step: string; paused?: boolean }) {
  if (!drawingSince.has(step)) { drawingSince.set(step, Date.now()); if (drawingSince.size > 20) drawingSince.delete(drawingSince.keys().next().value!); }
  const now = useNow(Date.now, !paused), waited = seconds(drawingSince.get(step)!, now);
  return <div className="reading-generating" role="status">
    <span className="reading-generating-bar" aria-hidden="true"><i /></span>
    <span>{waited < 60 ? t('正在生成图片… {seconds} 秒', { seconds: waited }) : t('正在生成图片… {time}', { time: elapsedClock(waited * 1000) })}</span>
    <small>{t('通常需要 20–40 秒')}</small>
  </div>;
}

// A step's state: a dot sending out a soft ring while it runs (as its node on the line does), a check when it is done,
// a cross when it failed, a grey square when it was cut off, a grey question when its source could not confirm how it ended.
export function StepState({ running, failed, filled = false, stopped = false, unconfirmed = false }: {
  running: boolean; failed: boolean; filled?: boolean; stopped?: boolean; unconfirmed?: boolean;
}) {
  if (running) return <span className="reading-step-state is-running" role="img" aria-label={t('进行中')} />;
  if (stopped && !failed) return <Stop size={16} weight="fill" className="reading-step-state is-stopped" aria-label={t('已中断')} />;
  if (unconfirmed && !failed) return <Question size={16} weight={filled ? 'fill' : 'regular'} className="reading-step-state is-unknown" aria-label={t('结果未能确认')} />;
  return failed ? <XCircle size={16} weight="fill" className="reading-step-state is-failed" aria-label={t('失败')} />
    : <CheckCircle size={16} weight={filled ? 'fill' : 'regular'} className="reading-step-state" aria-label={t('已完成')} />;
}

// What a message asks, in the word of its wait, at the end of a pane's conversation, where its other waiting states are, while main waits on the owner's answer to an agent's message
// (@主人), with what it asks; a click goes to that message. It locks nothing: the message box stays open. History never carries it (main sets it for live messages only).
export function OwnerDecisionLine({ projectId, decision }: { projectId: string; decision: OwnerDecision | null }) {
  if (!decision) return null;
  const asked = decision.excerpt.replace(/^@\S+[\s:：]*/, '');
  return <div className="reading-status is-waiting reading-decision" role="status">
    <button type="button" className="text-button" title={decision.excerpt || undefined} onClick={() => revealDecision(projectId, decision)}><DecisionWord decision={decision} t={t} /></button>
    {asked && <span>{asked}</span>}
  </div>;
}

// How long a round may give no sign of work before the working line says so.
export const QUIET_SECONDS = 120;
const seconds = (from: number, now: number) => Math.max(0, Math.floor((now - from) / 1000));

// When each session's last wait for the owner ended, Infinity while it lasts. Kept outside the line: the owner's answer moves the line to the end of
// the conversation, which mounts it anew.
const waitEnded = new Map<string, number>();
// Silence counts from the last sign of work or the end of the last wait, whichever is later.
function quietSince(sessionId: string, waiting: boolean, lastActivityAt: number) {
  if (waiting) waitEnded.set(sessionId, Infinity);
  else if (waitEnded.get(sessionId) === Infinity) waitEnded.set(sessionId, Date.now());
  return Math.max(lastActivityAt, waitEnded.get(sessionId) ?? 0);
}

// The agent at work, as its CLI shows it: a live mark, what it is doing, how long the round has run and how to stop it. startedAt: when the round
// began (else when the line was first drawn), in seconds for its first minute and then as a clock, as the sidebar's timers (59:41); lastActivityAt:
// its last sign of work, and after QUIET_SECONDS of none the line says so, gently, but never while `waiting`: the lead or one of its roles waits for
// the owner. `paused`: its card is out of sight, so the time stops, and it catches up at once when it shows again. `keys`: false where no box takes Esc.
export function WorkingLine({ agent, sessionId, label, waiting, startedAt, lastActivityAt, paused = false, keys = true }: {
  agent: AgentProvider; sessionId: string; label: ReactNode; waiting: boolean; startedAt?: number; lastActivityAt?: number; paused?: boolean; keys?: boolean;
}) {
  const [drawn] = useState(() => Date.now()), now = useNow(Date.now, !paused), ran = seconds(startedAt ?? drawn, now);
  const quiet = lastActivityAt === undefined ? 0 : seconds(quietSince(sessionId, waiting, lastActivityAt), now);
  return <div className={`reading-status is-working is-${agent}`} role="status">
    {agent === 'codex' && <i className="reading-status-mark" aria-hidden="true">•</i>}
    <span>{label}…</span>
    <small>{!keys ? ran < 60 ? t('{seconds} 秒', { seconds: ran }) : elapsedClock(ran * 1000)
      : ran < 60 ? t('{seconds} 秒 · Esc 中断', { seconds: ran }) : t('{time} · Esc 中断', { time: elapsedClock(ran * 1000) })}</small>
    {quiet >= QUIET_SECONDS && <small className="reading-status-quiet">
      {t(keys ? '已有 {minutes} 分钟没有新动静，可以再等等，也可以按 Esc 中断。' : '已 {minutes} 分钟没有动静', { minutes: Math.floor(quiet / 60) })}</small>}
  </div>;
}
