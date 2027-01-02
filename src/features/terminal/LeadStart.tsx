import { lazy, memo, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { CircleNotch, PaperPlaneRight, Terminal as TerminalIcon, Warning } from '@phosphor-icons/react';
import type { AgentProvider } from '../../shared/agent-events';
import type { AgentsState, ProjectTerminal, Result, SeatsInfo } from '../../shared/types';
import { t } from '../../shared/i18n';
import { cliNames } from '../../shared/cli-names';
import { openSeats } from '../../shared/routing-command.ts';
import { followSeats } from '../../shared/routing-store.ts';
import { draftOf, heldFirstMessage, keepDraft, watchFirstMessage } from '../../shared/first-message.ts';
import { onWorkspaceGone, terminalGone } from '../../shared/workspace-gone.ts';
import { savedWords } from '../../shared/source-sentence.ts';
import { leftToColumn } from '../../shared/column-focus.ts';
import { UserAvatar } from '../../shared/UserAvatar';
import { fullHintProps, HIDDEN_NOTE, useFittingHint } from '../../shared/useFittingHint';
import { markedWords, memberLabel, missedWords, TimelineStep, UserMessage, withQuote } from '../reading/feed-parts';
import { attachedWords, draftsOf, firstDraft, firstGoes, fitsPane, goOnTyping, hasFirst, holdPane, inPane, isReading, isUnsure, leaveTyping, mayHaveArrived, moveBox, readPane, returnFirst, sendFirst, settlePane, startFirst, takeInPane,
  together, typedOf, watchDrafts, wayOf, type Draft } from '../native-session/draft-handoff.ts';
import { useAttaching } from '../native-session/FileChips';
import { type NativeBridge, nativeBridge } from '../native-session/native-bridge.ts';
import { refreshNativeSession } from '../native-session/native-store.ts';
import { settleClicks } from '../native-session/NativeRequestCard';
import { PlacedWords } from '../native-session/composer-text.ts';
import { asksSignIn, knownCause, meantLead, returnedWords, unexplained } from '../native-session/native-words.ts';
import { aboutUnsent, picturesLost, readsLost, unsentList, waitsFor, whyUnsent, type UnsentRow, type UnsentWords } from '../native-session/unsent-list.ts';
import { adapterOf, agentIds, agentOfModel } from '../../../electron/features/cli-adapters/registry.mjs';
import { support } from '../../../electron/features/cli-adapters/capabilities.mjs';
import { dictateInto } from '../voice/voice-input';
import { POSITION_NAMES, type Position } from '../../shared/position-panes.ts';
import { joinButton, relayBar, researcherHints } from '../../shared/position-bar.ts';
import { VoiceButton } from '../voice/VoiceButton';
import { brandIconOf } from '../agents/AgentBrandIcon.ts';
import { beginLeadStart, boxDrawn, boxStandsFor, dropEndedStart, endLeadStart, forgetLeadStarts, leadKeepsExiting, leadStartOf, leadStartStands, moveLeadStart, noteLeadStarted,
  watchLeadStarts, type LeadStartRun, type Notice } from './lead-starts.ts';
import './lead-start.css';

// The room's earlier conversations load as a chunk of their own, as they do above a running conversation, and are skipped while their props
// stay the same: typing the first message does not redraw them.
const RoomHistory = lazy(() => import('../room/RoomHistory').then(module => ({ default: memo(module.RoomHistory) })));

type OnAction = <T,>(promise: Promise<Result<T>>) => Promise<T | undefined>;
type Seat = AgentProvider | null | 'unreadable';
// The CLIs on this computer: null while they are being looked for, 'unreadable' when that failed (main then says at the start what is wrong).
type Installed = AgentsState | null | 'unreadable';

// The message box's hints, as the conversation that takes the pane over writes them: the longest that fits its line is shown, and none when
// even the shortest does not.
const hints = () => [t('给它发消息 · Enter 发送，Shift+Enter 换行'), t('给它发消息 · Enter 发送'), t('给它发消息'), t('发消息')];

const labelOf = (agent: AgentProvider) => adapterOf(agent)!.manifest.label;
const useStore = <T,>(watch: (listener: () => void) => () => void, read: () => T) => useSyncExternalStore(watch, read, read);
const failed = (): Notice => ({ text: t('没有启动成功。'), retry: true });
// An installed CLI that only lacks its sign-in, with the command that signs in on this computer.
function signInWords(agent: AgentProvider) {
  const { label, command, signedOut } = adapterOf(agent)!.manifest;
  return signedOut ? t(signedOut) : t('{name} 已经安装，但还没有登录。请在终端运行 {command} 并按提示登录，然后点「重试」。', { name: label, command });
}
// Main's reason in words; a code nobody put in words is never shown as it is. agent: the CLI that was started on this computer.
const failedWords = (reason: string, agent?: AgentProvider | null) => agent && asksSignIn(reason) ? signInWords(agent) : knownCause(reason) ?? t('没有启动成功。');
// A start whose conversation never showed knows no cause itself: main's reason for the pane (error) says it.
const withCause = (notice: Notice, error: string | null, agent: AgentProvider | null): Notice =>
  error && notice.text === t('没有启动成功。') ? { ...notice, text: failedWords(error, agent) } : notice;

// Where no CLI can lead: the installed one that only lacks its sign-in, or undefined while the models of an installed one are still being read.
function signedOutOf({ cliStates, catalogErrors, catalogPending }: SeatsInfo) {
  const ready = agentIds().filter(id => cliStates?.[id] === 'ready');
  return ready.find(id => catalogErrors?.[id] === 'auth_required') ?? (ready.some(id => catalogPending?.[id] && !catalogErrors?.[id]) ? undefined : null);
}

// The pane's program: its saved conversation's own, else the orchestrator seat's. Undefined while main still looks for the programs it depends on.
function programOf(info: SeatsInfo, terminalId: string): Seat | undefined {
  const model = info.effective[info.lead]?.model, saved = info.savedLeads?.[terminalId];
  const agent = saved ?? (model ? agentOfModel(model) : info.leadAgent);
  return !saved && info.leadPending || agent && info.looking?.includes(agent) ? undefined : agent;
}

// The orchestrator seat's own CLI, also with conductor mode off. One that is not installed is said, never swapped for another.
// pane: the Researcher's, whose seat is another one. signedOut: with no CLI to lead on this computer, the one to sign in to; `check` has main look at it
// again, and the seat is not known meanwhile.
type SeatNow = { projectId: string; agent: Seat | undefined; signedOut: AgentProvider | null };
function useSeat(projectId: string, terminalId: string, pane: string | null, remote: boolean) {
  const [seat, setSeat] = useState<SeatNow | null>(null), checks = useRef(0);
  // The same seat stays the same object, so a team that changed elsewhere draws nothing here.
  const settle = (agent: Seat | undefined, signedOut: AgentProvider | null = null) => setSeat(known => known?.projectId === projectId && known.agent === agent
    && known.signedOut === signedOut ? known : { projectId, agent, signedOut });
  const read = (info: SeatsInfo | null) => {
    const agent = info ? programOf(info, terminalId) : 'unreadable';
    const signedOut = info && agent === null && !remote ? signedOutOf(info) : null;
    settle(signedOut === undefined ? undefined : agent, signedOut);
  };
  useEffect(() => {
    checks.current = 0;
    if (!window.agentrix?.routingSeats) { settle('unreadable'); return; }
    return followSeats(projectId, pane, info => { if (!checks.current) read(info); });
  }, [projectId, pane, terminalId]); // eslint-disable-line react-hooks/exhaustive-deps -- a project stays on its computer
  const known = seat?.projectId === projectId ? seat : null;
  const check = async () => {
    const mine = checks.current = Date.now() + Math.random();
    settle(undefined, known?.signedOut);
    const info = await window.agentrix.refreshRouting(projectId, pane, 'manual').catch(() => null);
    if (checks.current !== mine) return;
    checks.current = 0;
    if (info) read(info); else settle(null, known?.signedOut);
  };
  return { seat: known?.agent, signedOut: known?.signedOut ?? null, check };
}

// What this computer's installation says before a start; undefined while it is not known. Another computer's is its own.
function blocked(agent: AgentProvider, agents: Installed, remote: boolean, lead: string | null): Notice | null | undefined {
  if (remote || agents === 'unreadable') return null;
  if (!agents) return undefined;
  const found = agents[agent], name = labelOf(agent);
  if (!found?.installed) return { text: lead ? t('{lead}用的 {name} 还没有安装，请在设置的「编码助手」里安装。', { lead, name })
    : t('总指挥用的 {name} 还没有安装，请在设置的「编码助手」里安装。', { name }), section: 'agents' };
  if ('incomplete' in found && found.incomplete) return { text: t('{name} 的安装不完整，请在设置的「编码助手」里查看。', { name }), section: 'agents' };
  if (found.reason === 'too_old') return { text: t('{name} 版本过低，请在设置的「编码助手」里升级。', { name }), section: 'agents' };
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
// The words sent to it are held under the pane from the moment they were sent (src/shared/first-message.ts), and go to the split with the start. withWords:
// the owner's message began it. A conversation that a restore brought into the pane takes them by itself, and nothing is left to start: also one that
// main runs there and the window does not show yet. Main names a conversation that ended too, with the pane exited: that pane is free.
async function startLead(start: LeadStartRun, projectId: string, agent: AgentProvider, remote: boolean, split: boolean, onAction: OnAction,
  withWords: boolean, apart: boolean): Promise<Notice | null> {
  const terminalId = start.state.pane, state = await onAction(window.agentrix.getState());
  if (!leadStartStands(start) || withWords && !hasFirst(terminalId)) return null;
  const terminals = state?.projects.find(project => project.id === projectId)?.terminals ?? [], terminal = terminals.find(item => item.id === terminalId);
  if (terminal?.nativeRuntimeSessionId && terminal.status !== 'exited') return await refreshNativeSession(terminalId) ? null : failed();
  const free = !!terminal && !terminal.ownerShell && (!terminal.sessionId && !terminal.agentStarting || terminal.status === 'exited');
  // The owner's own terminal takes no words: they come back to the box.
  if (terminal && !free && !split) return terminal.ownerShell && hasFirst(terminalId) ? failed() : null;
  const id = free ? terminalId : terminal ? await onAction(window.agentrix.addTerminal(projectId, false)) : undefined;
  if (!id) return failed();
  // A conversation took the words while the split was being added: it stays empty.
  if (withWords && !hasFirst(terminalId)) return null;
  if (id !== terminalId && !moveLeadStart(start, id)) return null;
  return startIn(start, agent, remote, terminals, !withWords, apart);
}

// Once main started the CLI the start goes on until its conversation shows in the pane: a box drawn anew before that still shows the start, with its
// words sent. One that never shows ends as a start that failed; it counts as started all the same, or a CLI that exits at once would start forever.
async function startIn(start: LeadStartRun, agent: AgentProvider, remote: boolean, terminals: ProjectTerminal[], own: boolean, apart: boolean): Promise<Notice | null> {
  const id = start.state.pane, note = () => { if (leadStartStands(start)) noteLeadStarted(id); };
  // A remote pane's own start opens its terminal: main looks at the server's network there and then opens the conversation in the
  // pane (electron/features/ssh/view.cjs). The owner's first message is the owner asking: the conversation starts at once.
  if (remote && own) {
    const opened = await window.agentrix.startTerminal(id).catch(refusal);
    if (!opened.ok) return { text: failedWords(opened.error), retry: true };
    note();
    return null;
  }
  // The latest conversation is continued only where no other split of the project already runs this CLI: never one conversation twice.
  // A pane whose restore saved its own conversation continues that one: main resumes its number, not the newest in the history.
  const saved = terminals.find(item => item.id === id)?.savedConversation === true;
  // One of two positions (apart) never takes the newest one either: that may be the other's.
  const fresh = !saved && (apart || terminals.some(item => item.id !== id && item.agent === agent && (item.cliActive || !!item.agentStarting || !!item.nativeRuntimeSessionId)));
  const bridge = nativeBridge();
  if (!bridge) return failed();
  const started = await startNative(bridge, id, agent, fresh).catch(refusal);
  if (!leadStartStands(start)) return null;
  const shows = refreshNativeSession(id);
  if (!started.ok) return { text: failedWords(started.error, remote ? null : agent), section: 'agents', retry: true };
  const shown = await shows;
  note();
  return shown ? null : failed();
}

// Why the seat cannot start yet: routing unreadable, no CLI that can lead (or only one that is not signed in), or this computer's installation;
// undefined while it is not known. lead: the position's name, null for the one lead.
function seatBlock(seat: Seat | undefined, signedOut: AgentProvider | null, agents: Installed, remote: boolean, lead: string | null): Notice | null | undefined {
  if (seat === 'unreadable') return { text: lead ? t('读不到模型路由里的{lead}，暂时无法启动。', { lead }) : t('读不到模型路由里的总指挥，暂时无法启动。'), seats: true };
  if (seat === null && signedOut) return { text: signInWords(signedOut), seats: true, retry: true };
  if (seat === null && lead) return { text: t('还没有可以做{lead}的编码助手：请安装 {agents}，再到「团队与模型」里选{lead}。', { lead, agents: cliNames() }), section: 'agents', seats: true };
  if (seat === null) return { text: t('还没有可以做总指挥的编码助手：请安装 {agents}，再到「团队与模型」里选总指挥。', { agents: cliNames() }), section: 'agents', seats: true };
  return seat ? blocked(seat, agents, remote, lead) : undefined;
}

// The one line under the conversation: why nothing started with the ways to deal with it (none while a start is on its way), or what is going on.
// Drawn in place (no component of its own), so its buttons are the pane's.
function statusLine(notice: Notice | null, line: string | null, starting: boolean, actions: { retry: () => void; seats: () => void; newTerminal: () => void; join: ReactNode }) {
  if (!notice) return line && <p className="lead-start-status lead-start-line" role="status">{starting && <CircleNotch size={14} className="loading-spinner" />}{line}</p>;
  const settings = () => window.dispatchEvent(new CustomEvent('agentrix:open-settings', { detail: { section: notice.section } }));
  return <div className="lead-start-status">
    <p className="lead-start-notice" role="alert">{notice.text}</p>
    {!starting && <div className="lead-start-actions">
      {notice.section && <button type="button" className="text-button" onClick={settings}>{t('打开「编码助手」设置')}</button>}
      {notice.seats && <button type="button" className="text-button" onClick={actions.seats}>{t('团队与模型')}</button>}
      {notice.retry && <button type="button" className="text-button" onClick={actions.retry}>{t('重试')}</button>}
      {notice.exits && <button type="button" className="text-button" onClick={actions.newTerminal}><TerminalIcon size={13} />{t('新建终端')}</button>}
      {actions.join}
    </div>}
  </div>;
}

// The panes whose lead the owner stopped before it began, each with main's answer to that stop: nothing starts there until the owner asks, and then once main has
// answered. The conversation's view tells of it as it goes (NativeSessionView); one that goes without such a stop lets the pane start by itself again.
// The box's own start that the stop ended is no start of the pane any more: what main still says of it is no news.
const calledOff = new Map<string, Promise<unknown>>(), onTheirWay = new Set<LeadStartRun>();
globalThis.window?.addEventListener?.('agentrix:start-called-off', event => {
  const { terminalId, stopped } = (event as CustomEvent<{ terminalId: string; stopped?: Promise<unknown> }>).detail;
  if (!stopped) { calledOff.delete(terminalId); return; }
  calledOff.set(terminalId, stopped);
  for (const run of onTheirWay) if (run.state.pane === terminalId) { endLeadStart(run, null); dropEndedStart(terminalId); }
});
onWorkspaceGone(({ terminalIds }) => terminalIds.forEach(id => calledOff.delete(id)));

const unsure = () => t('送达状态未知，重发可能重复');
// The messages of the pane that came back, as an open conversation lists them (NativeSessionView): agent is its CLI by name, lead what its conversation is called. One
// that was for another lead names that one.
function returnedRows(terminalId: string, unsent: readonly Draft[], agent: string, lead: string, take: (id: string) => void) {
  const wordsFor = (item: Draft, meant = meantLead(item), tool = meant ?? agent): UnsentWords => ({ t, lead: meant ?? lead, wayOf,
    labelOf: target => memberLabel(target, t), unsure: draft => isUnsure(terminalId, draft) && unsure(),
    missed: (name, seat, unknown, reason) => missedWords([{ name, seat, status: unknown ? 'unknown' : 'failed', reason }]),
    reasonOf: (kept, to) => returnedWords(kept, to.lead ? tool : to.name) ?? (to.unknown ? null : unexplained(to.lead ? tool : '')) });
  return unsent.map((draft): UnsentRow => ({ id: draft.id, words: draft.text || draft.quote && markedWords(draft.quote.excerpt, null),
    about: [aboutUnsent(draft, wordsFor(draft)), attachedWords(draft, t)].filter(Boolean).join(' · '), why: whyUnsent(draft, wordsFor(draft)),
    waiting: waitsFor(draft, t) || !fitsPane(draft) && t('对话开始后可以取回'), take: fitsPane(draft) ? () => take(draft.id) : undefined }));
}

// The pane the words of a box go on in as it leaves: the split its start on its way added, else its own.
function goesOnIn(pane: string, drawn: number) {
  const start = leadStartOf(pane, drawn);
  return start && !start.notice ? start.pane : pane;
}

// Dictation goes into the terminal's draft: at the caret of the box while it stands for that terminal, and after its words once the box has left and no
// conversation takes them yet. A dictation under way goes along with the words, to the conversation that opens or to the pane the box is handed.
function useDictation(terminalId: string, drawn: number, box: RefObject<HTMLTextAreaElement | null>, writable: boolean) {
  const now = useRef(terminalId), caret = useRef<number | null>(null);
  now.current = terminalId;
  useLayoutEffect(() => { if (caret.current !== null) { box.current?.setSelectionRange(caret.current, caret.current); caret.current = null; } });
  useLayoutEffect(() => dictateInto(terminalId, (words, id) => {
    const node = now.current === id ? box.current : null, text = draftOf(id), typing = node && document.activeElement === node ? node : null;
    const at = typing?.selectionStart ?? text.length, end = typing?.selectionEnd ?? text.length;
    if (node) caret.current = at + words.length;
    keepDraft(id, text.slice(0, at) + words + text.slice(end));
    node?.focus();
  }, { available: id => writable && !terminalGone(id), goesTo: () => now.current === terminalId ? goesOnIn(terminalId, drawn) : now.current }), [terminalId, writable]);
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
  terminalId, projectId, kind = 'local', agents, armed, split = false, error = null, onAction, onNewTerminal, onError = ignoreError, onOpenLink, runningCount = 0, onExpand, image, position = null, opening = false,
}: {
  terminalId: string; projectId: string; kind?: 'local' | 'ssh'; agents: Installed; armed: boolean; split?: boolean; error?: string | null; onAction: OnAction;
  onNewTerminal: () => void; onError?: (message: string) => void; onOpenLink?: (target: string) => void; runningCount?: number; onExpand?: () => void;
  image?: string | null;
  // Which of a project's two positions talks here. The manager's pane has no message box: the owner writes to the Researcher.
  position?: Position | null;
  // Main opens the conversation here (opensInMain): nothing starts, and a message sent meanwhile waits, as before it is known whether the CLI can start.
  opening?: boolean;
}) {
  const lead = position && t(POSITION_NAMES[position]), writable = position !== 'manager';
  const remote = kind === 'ssh', { seat, signedOut, check } = useSeat(projectId, terminalId, position === 'researcher' ? terminalId : null, remote);
  const [wanted, setWanted] = useState(false);
  // Whether the pane's CLI kept exiting, and main's reason the owner has asked past (a message or 重试); a reason that has not been is told and
  // holds the start. Both are the pane's own: a box handed another pane (a small card's) takes that pane's, not those of the pane it left.
  const [held, setHeld] = useState(() => ({ pane: terminalId, halted: leadKeepsExiting(terminalId), answered: null as string | null }));
  const own = held.pane === terminalId ? held : { pane: terminalId, halted: leadKeepsExiting(terminalId), answered: null };
  if (own !== held) setHeld(own);
  const { halted, answered } = own;
  const askPast = () => { forgetLeadStarts(terminalId); dropEndedStart(terminalId); setHeld({ pane: terminalId, halted: false, answered: error }); };
  const told = error && error !== answered ? error : null;
  // The pane's start and words, kept outside the box (lead-starts.ts, draft-handoff.ts, first-message.ts): a box drawn anew as a card is
  // expanded or collapsed shows them as they are. The start is on its way while it has no notice; the words sent to it are under the split it goes to, and
  // under the box's own pane once it failed.
  const [drawn] = useState(boxDrawn), start = useStore(watchLeadStarts, () => leadStartOf(terminalId, drawn));
  readPane(terminalId);
  // Drawn again as main's words of an earlier start come, so they find their place.
  useStore(watchDrafts, () => typedOf(terminalId));
  useEffect(() => settlePane(terminalId));
  // The box shows the words of the terminal's draft, which its conversation goes on with and the disk has until they are sent.
  const { box: whole, unsent } = useStore(watchDrafts, () => draftsOf(terminalId)), draft = inPane(whole) ? whole : null, text = draft?.text ?? '';
  const target = start && !start.notice ? start.pane : terminalId;
  // The message sent: words alone, or a draft with what is attached to it, which stays in the list while that is still being read.
  const words = useStore(watchFirstMessage, () => heldFirstMessage(target)), first = useStore(watchDrafts, () => firstDraft(target));
  const sent = !!words || !!first, reading = !!first && target === terminalId && isReading(first);
  const asked = words ?? (first && !reading ? { at: first.first!.at, ...together(first) } : null);
  // queued: the message is sent, and waits to know whether the CLI can start.
  const starting = !!start && !start.notice, queued = sent && !firstGoes(target) && !starting;
  const pane = useRef(terminalId);
  useLayoutEffect(() => {
    const from = pane.current;
    pane.current = terminalId;
    const leave = boxStandsFor(terminalId, drawn, from);
    if (from !== terminalId) moveBox(from, terminalId);
    return leave;
  }, [terminalId]);
  const scroller = useRef<HTMLDivElement>(null), box = useRef<HTMLTextAreaElement>(null);
  // The conversation that opens in its place goes on with the words and the typing, also in a split the start added that this box was not handed yet.
  // So does this box with the typing in a conversation it takes the place of.
  useLayoutEffect(() => {
    goOnTyping(terminalId, box.current);
    return () => {
      const from = pane.current, to = goesOnIn(from, drawn);
      if (to !== from) moveBox(from, to);
      leaveTyping(to, box.current);
    };
  }, []);
  // The history's questions and team changes answer as they do in the conversation: only a button that has stood still takes a press.
  useLayoutEffect(() => scroller.current ? settleClicks(scroller.current) : undefined, []);
  useDictation(terminalId, drawn, box, writable);
  const { paste, dropping, area, chips, button: attachButton } = useAttaching({ terminalId, projectId, box: draft, writable, input: box, hold: holdPane });
  const shown = position ? researcherHints(t) : hints(), hint = useFittingHint(box, shown), hintId = `lead-hint-${terminalId}`, fullHint = fullHintProps(shown, hint, hintId);
  const agent = seat === 'unreadable' ? null : seat, local = remote ? null : agent ?? null;
  const block = opening ? undefined : seatBlock(seat, signedOut, agents, remote, lead), refused = remoteRefusal(agent, remote);
  const begin = (current: AgentProvider, withWords: boolean) => {
    setWanted(false);
    if (withWords) startFirst(terminalId);
    const run = beginLeadStart(terminalId), stopped = calledOff.get(terminalId);
    if (!run) return;
    calledOff.delete(terminalId); onTheirWay.add(run);
    const go = () => startLead(run, projectId, current, remote, split, onAction, withWords, !!position);
    void (stopped ? stopped.then(go) : go())
      .catch((error): Notice => ({ text: failedWords(refusal(error).error, local), retry: true })).then(notice => { onTheirWay.delete(run); endLeadStart(run, notice); });
  };
  // Known whether the CLI can start: the queued message goes with the start, or comes back to the box, where the reason stands.
  const known = block !== undefined;
  useEffect(() => {
    if (!queued || !known) return;
    if (agent && !block && !refused) begin(agent, true); else returnFirst(terminalId);
  }, [queued, known]); // eslint-disable-line react-hooks/exhaustive-deps -- once for each message that waited
  // Main's own start of the pane (a restore) that fails ends the one that waited for its conversation: the words sent to it come back.
  const failedInMain = !!told && !!start?.ended && !start.notice;
  useEffect(() => {
    if (!failedInMain) return;
    if (firstGoes(terminalId)) returnFirst(terminalId);
    dropEndedStart(terminalId);
  }, [failedInMain, terminalId]);
  // A 重试 that meets a CLI that cannot start is answered by the reason: what is installed later starts nothing on its account.
  useEffect(() => { if (wanted && block) setWanted(false); }, [wanted, !!block]);
  const ready = (armed && !calledOff.has(terminalId) || wanted) && !!agent && block === null && !start && !queued && !halted && !told;
  useEffect(() => {
    if (ready && agent) begin(agent, false);
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps -- one start per arming
  const opened = useRef<boolean | null>(null);
  useEffect(() => {
    const before = opened.current;
    opened.current = armed;
    if (armed && box.current && !leftToColumn(before)) box.current.focus();
  }, [armed]);
  useEffect(() => { if (sent) scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'instant' }); }, [sent]);
  const sendable = !!draft && !!(text.trim() || draft.images.length || draft.clip || draft.files.length) && !sent && !block && !refused;
  // The owner's message is the owner asking: it starts the CLI also after it kept exiting. One sent while the pane's own start is on its way waits for
  // it, and one sent before it is known whether the CLI can start waits for that.
  const send = () => {
    if (!sendable) return;
    if (!sendFirst(terminalId, target, !starting && !(agent && known)) || starting) return;
    askPast();
    if (agent && known) begin(agent, true);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault(); send();
  };
  // After a sign-in main looks at the CLI again first; the button goes meanwhile, so the keyboard stays in the box.
  const retry = () => { askPast(); setWanted(true); if (seat === null && signedOut) { void check(); box.current?.focus(); } };
  const exits: Notice | null = halted && agent ? { text: t('{name} 连续两次一启动就退出了，可能还没有登录。已停止自动启动，可以重试、新建终端自己运行，或打开「编码助手」设置查看。',
    { name: labelOf(agent) }), section: 'agents', retry: true, exits: true } : null;
  const notice = (start?.notice && withCause(start.notice, error, local)) ?? block ?? refused ?? (told ? { text: failedWords(told, local), retry: true } : exits);
  const line = (starting || opening) && agent ? t('正在启动 {name}…', { name: labelOf(agent) })
    : seat === undefined && signedOut ? t('正在检查 {agent}…', { agent: labelOf(signedOut) })
    : seat === undefined ? lead ? t('正在读取{lead}的设置…', { lead }) : t('正在读取总指挥的设置…')
    : queued && agent ? t('正在检查 {agent}…', { agent: labelOf(agent) }) : null;
  const cli = agent ? labelOf(agent) : t('总指挥'), name = lead ?? cli;
  const notes = draft && [mayHaveArrived(draft) && unsure(), picturesLost(draft, t), readsLost(draft, t)].filter(Boolean);
  const rows = returnedRows(terminalId, reading ? unsent : unsent.filter(each => each !== first), cli, name, id => { takeInPane(terminalId, id, withQuote); box.current?.focus(); });
  // Only a small card's empty middle takes the mark: a pane of an expanded project starts at once.
  const Mark = agent ? brandIconOf(agent) : null, marked = split && !sent && !notice && !unsent.length && (image || Mark);
  return <div className={`reading-view lead-start${dropping ? ' is-dropping' : ''}`} data-voice-target={writable ? terminalId : undefined} {...area}>
    <div className="reading-scroll-area">
      <div className="reading-scroll" ref={scroller} tabIndex={0}>
        <Suspense fallback={null}><RoomHistory projectId={projectId} terminalId={terminalId} session={null} scroller={scroller} autoLoad standalone onError={onError} onOpenLink={onOpenLink} /></Suspense>
        {asked && <TimelineStep at={asked.at} kind="user" who={t('你')} mark={<UserAvatar />} enter="user">
          <div className="reading-user reading-pending is-sending"><UserMessage {...asked} projectId={projectId} onError={onError} /></div></TimelineStep>}
        {statusLine(notice, line, starting || queued || opening, { retry, seats: () => openSeats({ projectId, terminalId }), newTerminal: onNewTerminal,
          join: position === 'researcher' && joinButton(t, projectId, onError) })}
      </div>
      {marked && <div className="lead-start-mark" aria-hidden="true">
        {image ? <img className="project-image" src={image} alt="" draggable={false} data-audit-ignore /> : Mark && <Mark size={64} />}</div>}
      <div className="reading-ring" aria-hidden="true" />
    </div>
    {runningCount > 0 && <button type="button" className="text-button lead-start-running" onClick={onExpand}>{t('{count} 个终端运行中 · 点击展开', { count: runningCount })}</button>}
    {draft?.unread && <p className="form-error native-error" role="alert">{savedWords(draft.unread, t)}</p>}
    {chips}
    {unsentList(rows, t, Warning)}
    {!!notes?.length && <div className="reading-attachments" role="status">{notes.map(note => <span key={note as string}>{note}</span>)}</div>}
    {!writable ? relayBar(t) : <div className="reading-composer">
      <PlacedWords input={box}><textarea ref={box} rows={1} value={text} aria-label={t('给 {name} 发消息', { name })} placeholder={hint} {...fullHint}
        onChange={event => keepDraft(terminalId, event.target.value)} onKeyDown={onKeyDown} onPaste={paste} /></PlacedWords>{fullHint['aria-describedby'] && <span id={hintId} style={HIDDEN_NOTE}>{shown[0]}</span>}
      {attachButton}
      <VoiceButton terminalId={terminalId} sessionId={null} name={name} size={16} onError={onError} />
      <button type="button" className="icon-button reading-send" title={t('发送')} aria-label={t('发送')} disabled={!sendable} onClick={send}><PaperPlaneRight size={16} weight="fill" /></button>
    </div>}
  </div>;
}
