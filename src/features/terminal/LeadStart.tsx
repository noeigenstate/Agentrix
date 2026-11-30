import { useEffect, useState, type KeyboardEvent, type SyntheticEvent } from 'react';
import { CircleNotch, Terminal as TerminalIcon } from '@phosphor-icons/react';
import type { AgentProvider } from '../../shared/agent-events';
import type { AgentsState, ProjectTerminal, Result } from '../../shared/types';
import { t } from '../../shared/i18n';
import { type NativeBridge, nativeBridge } from '../native-session/native-bridge.ts';
import { refreshNativeSession } from '../native-session/native-store.ts';
import { reasonWords } from '../native-session/native-words.ts';
import { adapterOf, agentOfModel } from '../../../electron/features/cli-adapters/registry.mjs';
import { support } from '../../../electron/features/cli-adapters/capabilities.mjs';
import { forgetLeadStarts, leadKeepsExiting, noteLeadStarted } from './lead-starts.ts';
import './lead-start.css';

type OnAction = <T,>(promise: Promise<Result<T>>) => Promise<T | undefined>;
// Why the pane has no session: the sentence, the settings page that deals with it, whether trying again can help, and
// whether the CLI keeps exiting (then a new terminal of the owner's is offered in place of this pane's).
type Notice = { text: string; section?: 'agents' | 'runtime'; retry?: true; exits?: true };
type Seat = AgentProvider | null | 'unreadable';

const labelOf = (agent: AgentProvider) => adapterOf(agent)!.manifest.label;
const failed = (): Notice => ({ text: t('没有启动成功。'), retry: true });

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
  // An old Claude Code still runs in the terminal; a CLI with no terminal path cannot start at all.
  if (found.reason === 'too_old' && !support(adapterOf(agent)!.manifest, 'terminal').ok) return { text: t('{name} 版本过低，请在智能体设置里升级。', { name }), section: 'agents' };
  return null;
}

type History = Partial<Record<AgentProvider, { id: string; at: number } | null>>;
const folderHistory = (id: string) => window.agentrix.agentHistory(id).then((result): History => result.ok ? result.value : {}, (): History => ({}));

async function startNative(bridge: NativeBridge, id: string, agent: AgentProvider, fresh: boolean) {
  // Antigravity lists its own conversations and continues the newest; the others continue the folder's latest one main found.
  if (!adapterOf(agent)!.manifest.install.npm && bridge.history && bridge.resume) {
    const listed = fresh ? null : await bridge.history(id, agent).catch(() => null), latest = listed?.ok ? listed.value[0] : undefined;
    return latest ? bridge.resume(id, { agent, sessionId: latest.id }) : bridge.start(id, { agent });
  }
  return bridge.start(id, { agent, resume: !fresh && !!(await folderHistory(id))[agent] });
}

// A start that fails is told in the pane it leaves, in main's words: not again as a message in the corner. Only a small card's
// start (`split`) opens a split of its own when its pane is taken. A pane's own start starts nothing in a pane that is the
// owner's terminal or gained a session meanwhile (a restore that came after the start screen): no second split for it.
async function startLead(terminalId: string, projectId: string, agent: AgentProvider, remote: boolean, split: boolean, onAction: OnAction): Promise<Notice | null> {
  const state = await onAction(window.agentrix.getState());
  const terminals = state?.projects.find(project => project.id === projectId)?.terminals ?? [], terminal = terminals.find(item => item.id === terminalId);
  const free = !!terminal && !terminal.ownerShell && (!terminal.sessionId || terminal.status === 'exited');
  if (terminal && !free && !split) return null;
  const id = free ? terminalId : terminal ? await onAction(window.agentrix.addTerminal(projectId, false)) : undefined;
  if (!id) return failed();
  const notice = await startIn(id, projectId, agent, remote, terminals, onAction);
  if (!notice) noteLeadStarted(id);
  return notice;
}

async function startIn(id: string, projectId: string, agent: AgentProvider, remote: boolean, terminals: ProjectTerminal[], onAction: OnAction): Promise<Notice | null> {
  // The latest conversation is continued only where no other split of the project already runs this CLI: never one conversation twice.
  const fresh = terminals.some(item => item.id !== id && item.agent === agent && (item.cliActive || !!item.agentStarting || !!item.nativeRuntimeSessionId));
  const bridge = nativeBridge();
  if (!bridge || !support(adapterOf(agent)!.manifest, remote ? 'ssh.native' : 'native').ok) {
    const mode = !fresh && (await folderHistory(id))[agent] ? 'continue' : 'new';
    return await onAction(window.agentrix.agentLaunch(id, agent, mode)) === undefined ? failed() : null;
  }
  // Main refuses a Claude start with no path only for a missing key under API-only.
  const usage = await bridge.usage(projectId).catch(() => null), next = usage?.ok ? usage.value.agents[agent]?.next : null;
  if (next?.reason === 'no_key' && !next.path) return { text: t('只用 API 运行，但还没有保存 API key。请到设置的「运行方式」里保存。'), section: 'runtime', retry: true };
  const started = await startNative(bridge, id, agent, fresh).catch(error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
  refreshNativeSession(id);
  return started.ok ? null : { text: reasonWords(started.error) ?? started.error, section: 'agents', retry: true };
}

// A pane with no session starts the orchestrator seat's CLI and model, continuing its latest conversation. It starts when `armed`
// (the selected pane of an expanded project) or as the owner clicks or starts typing in it (Tab moving through the cards does
// not), so opening the app starts nothing. A CLI that twice exited right after starting is not started again until the owner
// asks. 只打开终端 stays beside it, and is the way to work when the seat's CLI cannot start.
export function LeadStart({ terminalId, projectId, kind = 'local', agents, armed, split = false, onAction, onOpenTerminal, onNewTerminal, runningCount = 0, onExpand }: {
  terminalId: string; projectId: string; kind?: 'local' | 'ssh'; agents: AgentsState | null; armed: boolean; split?: boolean; onAction: OnAction;
  onOpenTerminal: (id: string) => void; onNewTerminal: () => void; runningCount?: number; onExpand?: () => void;
}) {
  const remote = kind === 'ssh', seat = useSeat(projectId);
  const [touched, setTouched] = useState(false);
  const [opening, setOpening] = useState(false);
  const [halted, setHalted] = useState(() => leadKeepsExiting(terminalId));
  const [attempt, setAttempt] = useState<{ terminalId: string; notice: Notice | null } | null>(null);
  const agent = seat === 'unreadable' ? null : seat;
  const block = seat === 'unreadable' ? { text: t('读不到模型路由里的总指挥，暂时无法启动。') }
    : seat === null ? { text: t('还没有安装可以做总指挥的助手，请在智能体设置里安装。'), section: 'agents' as const }
      : seat ? blocked(seat, agents, remote) : undefined;
  const tried = attempt?.terminalId === terminalId ? attempt : null, starting = !!tried && !tried.notice;
  const ready = (armed || touched) && !!agent && block === null && !tried && !opening && !halted;
  useEffect(() => {
    if (!ready || !agent) return;
    setAttempt({ terminalId, notice: null });
    void startLead(terminalId, projectId, agent, remote, split, onAction).then(notice => setAttempt({ terminalId, notice }));
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps -- one start per arming
  const touch = (event: SyntheticEvent) => { if (!(event.target as Element).closest?.('button')) setTouched(true); };
  const typed = (event: KeyboardEvent) => { if (event.key.length === 1 || event.key === 'Enter') touch(event); };
  const retry = () => { forgetLeadStarts(terminalId); setHalted(false); setTouched(true); setAttempt(null); };
  const openTerminal = async () => {
    setOpening(true);
    // Main answers a started terminal with no value ({ ok: true, value: undefined }), so success is read from the receipt, not from a value.
    const started = window.agentrix.startTerminal(terminalId).then(result => result.ok ? { ok: true as const, value: true } : result);
    if (await onAction(started)) onOpenTerminal(terminalId);
    setOpening(false);
  };
  const exits: Notice | null = halted && agent ? { text: t('{name} 连续两次一启动就退出了，可能还没有登录。已停止自动启动，可以重试、新建终端自己运行，或打开智能体设置查看。',
    { name: labelOf(agent) }), section: 'agents', retry: true, exits: true } : null;
  const notice = tried?.notice ?? block ?? exits;
  const line = starting ? t('正在启动 {name}…', { name: labelOf(agent!) }) : agent ? t('点一下这里，用 {name} 开始', { name: labelOf(agent) }) : t('正在读取总指挥的设置…');
  return <div className="lead-start" tabIndex={0} onPointerDown={touch} onKeyDown={typed}>
    {notice ? <p className="lead-start-notice" role="alert">{notice.text}</p>
      : <p className="lead-start-line">{starting && <CircleNotch size={14} className="loading-spinner" />}{line}</p>}
    {!starting && <div className="lead-start-actions">
      {notice?.section && <button type="button" className="text-button"
        onClick={() => window.dispatchEvent(new CustomEvent('agentrix:open-settings', { detail: { section: notice.section } }))}>{t('打开智能体设置')}</button>}
      {notice?.retry && <button type="button" className="text-button" onClick={retry}>{t('重试')}</button>}
      {notice?.exits ? <button type="button" className="text-button" onClick={onNewTerminal}><TerminalIcon size={13} />{t('新建终端')}</button>
        : <button type="button" className="text-button" disabled={opening} onClick={() => void openTerminal()}><TerminalIcon size={13} />{t('只打开终端')}</button>}
    </div>}
    {runningCount > 0 && <button type="button" className="text-button lead-start-running" onClick={onExpand}>{t('{count} 个终端运行中 · 点击展开', { count: runningCount })}</button>}
  </div>;
}
