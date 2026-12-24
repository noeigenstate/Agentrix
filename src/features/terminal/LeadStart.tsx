import { lazy, memo, Suspense, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { CircleNotch, PaperPlaneRight, Terminal as TerminalIcon } from '@phosphor-icons/react';
import type { AgentProvider } from '../../shared/agent-events';
import type { AgentsState, ProjectTerminal, Result } from '../../shared/types';
import { t } from '../../shared/i18n';
import { cliNames } from '../../shared/cli-names';
import { openSeats } from '../../shared/routing-command.ts';
import { draftOf, holdFirstMessage, keepDraft, takeFirstMessage } from '../../shared/first-message.ts';
import { UserAvatar } from '../../shared/UserAvatar';
import { fullHintProps, HIDDEN_NOTE, useFittingHint } from '../../shared/useFittingHint';
import { TimelineStep, UserMessage } from '../reading/feed-parts';
import { type NativeBridge, nativeBridge } from '../native-session/native-bridge.ts';
import { refreshNativeSession } from '../native-session/native-store.ts';
import { reasonWords } from '../native-session/native-words.ts';
import { adapterOf, agentOfModel } from '../../../electron/features/cli-adapters/registry.mjs';
import { support } from '../../../electron/features/cli-adapters/capabilities.mjs';
import { forgetLeadStarts, leadKeepsExiting, noteLeadStarted } from './lead-starts.ts';
import './lead-start.css';

// The room's earlier conversations load as a chunk of their own, as they do above a running conversation, and are skipped while their props
// stay the same: typing the first message does not redraw them.
const RoomHistory = lazy(() => import('../room/RoomHistory').then(module => ({ default: memo(module.RoomHistory) })));

type OnAction = <T,>(promise: Promise<Result<T>>) => Promise<T | undefined>;
// Why the pane has no session: the sentence, the settings page that deals with it, whether Team & models does, whether trying again can help,
// and whether the CLI keeps exiting (then a new terminal of the owner's is offered for running it by hand).
type Notice = { text: string; section?: 'agents'; seats?: true; retry?: true; exits?: true };
type Seat = AgentProvider | null | 'unreadable';

// The message box's hints, as the conversation that takes the pane over writes them: the longest that fits its line is shown.
const hints = () => [t('给它发消息 · Enter 发送，Shift+Enter 换行'), t('给它发消息 · Enter 发送'), t('给它发消息'), t('发消息')];

const labelOf = (agent: AgentProvider) => adapterOf(agent)!.manifest.label;
const failed = (): Notice => ({ text: t('没有启动成功。'), retry: true });
// Main's reason in words; a code nobody put in words (rpc_timeout) is never shown as it is.
const failedWords = (reason: string) => reasonWords(reason) ?? t('没有启动成功。');
// Words given back to the box go before those the owner wrote there since: neither is lost or written over.
const giveBack = (words: string) => (current: string) => current ? `${words}\n\n${current}` : words;

// The orchestrator seat's own CLI, also with conductor mode off. One that is not installed is said, never swapped for another.
function useSeat(projectId: string) {
  const [seat, setSeat] = useState<{ projectId: string; agent: Seat } | null>(null);
  useEffect(() => {
    const api = window.agentrix;
    if (!api?.routingSeats) { setSeat({ projectId, agent: 'unreadable' }); return; }
    let active = true, request = 0;
    const load = () => {
      const mine = ++request, settle = (agent: Seat) => { if (active && request === mine) setSeat({ projectId, agent }); };
      void api.routingSeats(projectId, null).then(info => {
        const model = info?.effective[info.lead]?.model;
        settle(!info ? 'unreadable' : model ? agentOfModel(model) : info.leadAgent);
      }, () => settle('unreadable'));
    };
    load();
    const off = api.onRouting?.(load);
    return () => { active = false; off?.(); };
  }, [projectId]);
  return seat?.projectId === projectId ? seat.agent : undefined;
}

// What this computer's installation says before a start; undefined while it is not known. Another computer's is its own.
function blocked(agent: AgentProvider, agents: AgentsState | null, remote: boolean): Notice | null | undefined {
  if (remote) return null;
  if (!agents) return undefined;
  const found = agents[agent], name = labelOf(agent);
  if (!found?.installed) return { text: t('总指挥用的 {name} 还没有安装，请在智能体设置里安装。', { name }), section: 'agents' };
  if ('incomplete' in found && found.incomplete) return { text: t('{name} 的安装不完整，请在智能体设置里查看。', { name }), section: 'agents' };
  if (found.reason === 'too_old') return { text: t('{name} 版本过低，请在智能体设置里升级。', { name }), section: 'agents' };
  return null;
}

// A seat whose CLI does not run on another computer (one without the `ssh.native` capability) is refused before anything is made: the words stay in the box, no
// split is added and nothing is sent. The pane's own start still opens its terminal, where main says the same (electron/features/ssh/view.cjs).
function remoteRefusal(agent: AgentProvider | null | undefined, remote: boolean): Notice | null {
  if (!remote || !agent || support(adapterOf(agent)!.manifest, 'ssh.native').ok) return null;
  return { text: t('总指挥用的 {name} 不能在 SSH 项目里运行，所以这里只能打开终端。请在「团队与模型」里为总指挥选 {names}，再发消息。',
    { name: labelOf(agent), names: cliNames('or', true) }), seats: true };
}

const refusal = (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) });

// The latest conversation is continued through main's resume, which takes the number it saved and else, for a local pane, the newest in the
// history (an SSH pane continues only its own). A lookup that
// fails is a refusal with its reason, told with 重试: it never starts a new conversation in place of the one it could not find. Only main's empty
// answer (it looked, and there is none) starts a new one.
async function startNative(bridge: NativeBridge, id: string, agent: AgentProvider, fresh: boolean): Promise<Result<unknown>> {
  if (fresh) return bridge.start(id, { agent });
  const resumed = bridge.resume ? await bridge.resume(id, { agent }) : await bridge.start(id, { agent, resume: true });
  return resumed.ok && !resumed.value?.runtimeSessionId ? bridge.start(id, { agent }) : resumed;
}

// A start that fails is told in the pane it leaves, in main's words: not again as a message in the corner. Only a small card's
// start (`split`) opens a split of its own when its pane is taken. A pane's own start starts nothing in a pane that is the
// owner's terminal or gained a session meanwhile (a restore that came after this pane was drawn): no second split for it.
// words: the owner's first message, held under the split that starts for the conversation that takes it over (src/shared/first-message.ts);
// `id` is that split, where a failed start takes the words back.
async function startLead(terminalId: string, projectId: string, agent: AgentProvider, remote: boolean, split: boolean, onAction: OnAction,
  words: string | null): Promise<{ notice: Notice | null; id: string }> {
  const state = await onAction(window.agentrix.getState());
  const terminals = state?.projects.find(project => project.id === projectId)?.terminals ?? [], terminal = terminals.find(item => item.id === terminalId);
  const free = !!terminal && !terminal.ownerShell && (!terminal.sessionId || terminal.status === 'exited');
  if (terminal && !free && !split) {
    // The conversation a restore brought into this pane takes the words; the owner's own terminal takes none, and they come back to the box.
    if (words !== null && !terminal.ownerShell) { holdFirstMessage(terminalId, words); return { notice: null, id: terminalId }; }
    return { notice: words === null ? null : failed(), id: terminalId };
  }
  const id = free ? terminalId : terminal ? await onAction(window.agentrix.addTerminal(projectId, false)) : undefined;
  if (!id) return { notice: failed(), id: terminalId };
  if (words !== null) holdFirstMessage(id, words);
  const notice = await startIn(id, agent, remote, terminals, words === null);
  if (!notice) noteLeadStarted(id);
  return { notice, id };
}

async function startIn(id: string, agent: AgentProvider, remote: boolean, terminals: ProjectTerminal[], own: boolean): Promise<Notice | null> {
  // A remote pane's own start opens its terminal: main looks at the server's network there and then opens the conversation in the
  // pane (electron/features/ssh/view.cjs). The owner's first message is the owner asking: the conversation starts at once.
  if (remote && own) {
    const opened = await window.agentrix.startTerminal(id).catch(refusal);
    return opened.ok ? null : { text: failedWords(opened.error), retry: true };
  }
  // The latest conversation is continued only where no other split of the project already runs this CLI: never one conversation twice.
  // A pane whose restore saved its own conversation continues that one: main resumes its number, not the newest in the history.
  const saved = terminals.find(item => item.id === id)?.savedConversation === true;
  const fresh = !saved && terminals.some(item => item.id !== id && item.agent === agent && (item.cliActive || !!item.agentStarting || !!item.nativeRuntimeSessionId));
  const bridge = nativeBridge();
  if (!bridge) return failed();
  const started = await startNative(bridge, id, agent, fresh).catch(refusal);
  refreshNativeSession(id);
  return started.ok ? null : { text: failedWords(started.error), section: 'agents', retry: true };
}

// Why the seat cannot start yet: routing unreadable, no CLI that can lead, or this computer's installation; undefined while it is not known.
function seatBlock(seat: Seat | undefined, agents: AgentsState | null, remote: boolean): Notice | null | undefined {
  if (seat === 'unreadable') return { text: t('读不到模型路由里的总指挥，暂时无法启动。'), seats: true };
  if (seat === null) return { text: t('还没有可以做总指挥的编码助手：请安装 {agents}，再到「团队与模型」里选总指挥。', { agents: cliNames() }), section: 'agents', seats: true };
  return seat ? blocked(seat, agents, remote) : undefined;
}

// The one line under the conversation: why nothing started with the ways to deal with it (none while a start is on its way), or what is going on.
// Drawn in place (no component of its own), so its buttons are the pane's.
function statusLine(notice: Notice | null, line: string | null, starting: boolean, actions: { retry: () => void; seats: () => void; newTerminal: () => void }) {
  if (!notice) return line && <p className="lead-start-status lead-start-line" role="status">{starting && <CircleNotch size={14} className="loading-spinner" />}{line}</p>;
  const settings = () => window.dispatchEvent(new CustomEvent('agentrix:open-settings', { detail: { section: notice.section } }));
  return <div className="lead-start-status">
    <p className="lead-start-notice" role="alert">{notice.text}</p>
    {!starting && <div className="lead-start-actions">
      {notice.section && <button type="button" className="text-button" onClick={settings}>{t('打开智能体设置')}</button>}
      {notice.seats && <button type="button" className="text-button" onClick={actions.seats}>{t('团队与模型')}</button>}
      {notice.retry && <button type="button" className="text-button" onClick={actions.retry}>{t('重试')}</button>}
      {notice.exits && <button type="button" className="text-button" onClick={actions.newTerminal}><TerminalIcon size={13} />{t('新建终端')}</button>}
    </div>}
  </div>;
}

// A pane with no session is already the conversation: the room's earlier conversations above, and the message box. The orchestrator seat's CLI and
// model (Team & models) start, continuing its latest conversation, when the pane is `armed` (the selected pane of an expanded project) or with the
// owner's first message, which the conversation that takes the pane over sends; opening the app, a press, focus or typing start nothing. While
// it starts one line says so; why nothing started is one sentence with the way to deal with it. A CLI that twice exited right after starting is
// not started again until the owner asks (a message or 重试), nor is a pane main left without a session with its reason (`error`, a restart or
// start that failed): starting it by itself would fail, retry and fail again. A plain terminal is the menu's 新建终端并分屏, never offered here.
// The default error handler is one function, so the room's history keeps the same props while the owner types.
const ignoreError = () => {};
export function LeadStart({
  terminalId, projectId, kind = 'local', agents, armed, split = false, error = null, onAction, onNewTerminal, onError = ignoreError, onOpenLink, runningCount = 0, onExpand,
}: {
  terminalId: string; projectId: string; kind?: 'local' | 'ssh'; agents: AgentsState | null; armed: boolean; split?: boolean; error?: string | null; onAction: OnAction;
  onNewTerminal: () => void; onError?: (message: string) => void; onOpenLink?: (target: string) => void; runningCount?: number; onExpand?: () => void;
}) {
  const remote = kind === 'ssh', seat = useSeat(projectId);
  const [wanted, setWanted] = useState(false);
  // Whether the pane's CLI kept exiting, and main's reason the owner has asked past (a message or 重试); a reason that has not been is told and
  // holds the start. Both are the pane's own: a box handed another pane (a small card's) takes that pane's, not those of the pane it left.
  const [held, setHeld] = useState(() => ({ pane: terminalId, halted: leadKeepsExiting(terminalId), answered: null as string | null }));
  const own = held.pane === terminalId ? held : { pane: terminalId, halted: leadKeepsExiting(terminalId), answered: null };
  if (own !== held) setHeld(own);
  const { halted, answered } = own;
  const askPast = () => { forgetLeadStarts(terminalId); setHeld({ pane: terminalId, halted: false, answered: error }); };
  const told = error && error !== answered ? error : null;
  // The box's own start: on its way while it has no notice. A small card's box keeps it as the card hands it the split that start added.
  const [attempt, setAttempt] = useState<{ notice: Notice | null } | null>(null);
  const [text, setText] = useState(() => draftOf(terminalId));
  const [asked, setAsked] = useState<{ text: string; at: number } | null>(null);
  const starting = !!attempt && !attempt.notice;
  // The words not sent are the pane's: a box drawn anew for it starts from them, and a box handed another pane takes them along, after the
  // words that pane kept. Words a start left waiting for a conversation that never took them (its CLI went away) come back to the box; never
  // those of this box's own start on its way, which wait under the split it added for the conversation that opens there.
  const pane = useRef(terminalId);
  useEffect(() => {
    const moved = pane.current !== terminalId, kept = moved ? draftOf(terminalId) : '', back = starting ? null : takeFirstMessage(terminalId);
    if (moved) { keepDraft(pane.current, ''); pane.current = terminalId; }
    for (const words of [kept, back?.text]) if (words) setText(giveBack(words));
  }, [terminalId]); // eslint-disable-line react-hooks/exhaustive-deps -- asked once for each pane the box stands for
  useEffect(() => keepDraft(terminalId, text), [terminalId, text]);
  const scroller = useRef<HTMLDivElement>(null), box = useRef<HTMLTextAreaElement>(null);
  const shown = hints(), hint = useFittingHint(box, shown) || shown.at(-1)!, hintId = `lead-hint-${terminalId}`, fullHint = fullHintProps(shown, hint, hintId);
  const agent = seat === 'unreadable' ? null : seat;
  const block = seatBlock(seat, agents, remote), refused = remoteRefusal(agent, remote);
  const begin = (current: AgentProvider, words: string | null) => {
    setAttempt({ notice: null });
    void startLead(terminalId, projectId, current, remote, split, onAction, words).then(({ notice, id }) => {
      // A failed start gives the words back, also ones sent while a start of the pane's own was on its way, before any written meanwhile.
      const back = notice ? takeFirstMessage(id) ?? (words === null ? null : { text: words }) : null;
      if (back) { setText(giveBack(back.text)); setAsked(null); }
      setAttempt({ notice });
    });
  };
  const ready = (armed || wanted) && !!agent && block === null && !attempt && !halted && !told;
  useEffect(() => {
    if (!ready || !agent) return;
    setWanted(false); begin(agent, null);
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps -- one start per arming
  useEffect(() => { if (armed) box.current?.focus(); }, [armed]);
  const sendable = !!text.trim() && !asked && !!agent && block === null && !refused;
  // The owner's message is the owner asking: it starts the CLI also after it kept exiting. One sent while the pane's own start is on its way waits for it.
  const send = () => {
    const words = text.trim();
    if (!sendable || !agent) return;
    setText(''); setAsked({ text: words, at: Date.now() });
    if (starting) { holdFirstMessage(terminalId, words); return; }
    askPast(); begin(agent, words);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault(); send();
  };
  const retry = () => { askPast(); setAttempt(null); setWanted(true); };
  const exits: Notice | null = halted && agent ? { text: t('{name} 连续两次一启动就退出了，可能还没有登录。已停止自动启动，可以重试、新建终端自己运行，或打开智能体设置查看。',
    { name: labelOf(agent) }), section: 'agents', retry: true, exits: true } : null;
  const notice = attempt?.notice ?? block ?? refused ?? (told ? { text: failedWords(told), retry: true } : exits);
  const line = starting && agent ? t('正在启动 {name}…', { name: labelOf(agent) }) : seat === undefined ? t('正在读取总指挥的设置…') : null;
  const name = agent ? labelOf(agent) : t('总指挥');
  return <div className="reading-view lead-start">
    <div className="reading-scroll-area">
      <div className="reading-scroll" ref={scroller} tabIndex={0}>
        <Suspense fallback={null}><RoomHistory projectId={projectId} terminalId={terminalId} session={null} scroller={scroller} autoLoad onError={onError} onOpenLink={onOpenLink} /></Suspense>
        {asked && <TimelineStep at={asked.at} kind="user" who={t('你')} mark={<UserAvatar />} enter="user">
          <div className="reading-user reading-pending is-sending"><UserMessage text={asked.text} /></div></TimelineStep>}
        {statusLine(notice, line, starting, { retry, seats: () => openSeats({ projectId, terminalId }), newTerminal: onNewTerminal })}
      </div>
    </div>
    {runningCount > 0 && <button type="button" className="text-button lead-start-running" onClick={onExpand}>{t('{count} 个终端运行中 · 点击展开', { count: runningCount })}</button>}
    <div className="reading-composer">
      <textarea ref={box} rows={1} value={text} aria-label={t('给 {name} 发消息', { name })} placeholder={hint} {...fullHint}
        onChange={event => setText(event.target.value)} onKeyDown={onKeyDown} />{fullHint['aria-describedby'] && <span id={hintId} style={HIDDEN_NOTE}>{shown[0]}</span>}
      <button type="button" className="icon-button reading-send" title={t('发送')} aria-label={t('发送')} disabled={!sendable} onClick={send}><PaperPlaneRight size={16} weight="fill" /></button>
    </div>
  </div>;
}
