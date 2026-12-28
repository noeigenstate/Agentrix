import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowCounterClockwise, ArrowsClockwise, CaretDown, CheckCircle, DotsThree, LockSimple, MagnifyingGlass, Plus, Prohibit, SidebarSimple, User, Warning, X,
} from '@phosphor-icons/react';
import { aliasTarget, modelLabel } from '../../shared/routing-command.ts';
import { useReorder, type ReorderTarget } from '../workspace/useProjectReorder';
import { nativeBridge } from '../native-session/native-bridge.ts';
import type { AgentProvider, SwitchState } from '../../shared/agent-events';
import { agentShortLabel } from '../../shared/agent-label.ts';
import type {
  FastMode, ProjectTerminal, RoleConfig, RoutingAction, RoutingConfig, Seat, SeatId, SeatIssue, SeatMap, SeatModel, SeatsInfo, TeamRole, Workspace,
} from '../../shared/types';
import { effortWord, fastTiers, fastWord, isFast } from '../../shared/fast-mode.ts';
import { t, currentLanguage } from '../../shared/i18n';
import {
  paletteGroups, ageOf, ageChange, menuPlacement, withInstalled, assignCustom, assignModel, baselineFor, cleanDraft, configFor, draftRoles, resolveDraftSeats, updateDraftSeats,
  allowedEffortsFor, changedSeats, defaultEffortFor, firstRefusal, getSlot, isAvailable, issuesOf, modelRow, rowFor, seatOf,
  sameSeat, saveSeats, setEffort, setFast, startScope, swapSlots, agentOfModel, allowsUltracode, withSlot, moveRole,
  displayedSeat, seatSettingText, keepSeat, listReadFailed, refusedEffort, runningFast, savedDigest, unreadSpeed, withSavedDigest, infoFor, withTemplate, type Edit, type Scope, type SlotId,
} from './routing-seats';
import { adapters, adapterOf, adapterOfModel } from '../../../electron/features/cli-adapters/registry.mjs';
import { canLead, support } from '../../../electron/features/cli-adapters/capabilities.mjs';
import { baseSeatId, EFFORT, formatReplicaName, replicaOfSeat } from '../../../electron/features/routing/seat-rules.mjs';
import { roleBrandIcons } from './AgentBrandIcon.ts';
import { roleIconOf } from '../../shared/routing-role-icons.ts';
import { checkTeamRules, nextRoleId } from '../../../electron/features/routing/role-rules.mjs';
import { accessSummary, blankDefinition, FAST_REASONS, fitNotes, roleColon, roleDefinition, roleName, RoleEditor, sameRoleConfig, spawnRole } from './RoleEditor';
import { resolveRouting, RoutingReview, routingError, routingLayer } from './RoutingReview';
import { TeamMemoryTab } from '../team-memory/TeamMemoryTab';
import { BatchNotice, BatchRemove, LibraryAdd, LibraryCount, LibraryTick, TeamPick, TeamSelectBar, type Asking, type TeamSelection } from './SeatsBatch';
import { BatchModels, CustomModel, type CustomText } from './SeatsBatchModels';
import type { ModelPlan } from './seats-batch-models.ts';
import { batchOf, copyId, pickRange, renamedBatch, roomFor, undoBatch, undoLosses, withoutRoles, type Batch, type LibraryPicks, type RolePick } from './seats-batch';
import './seats-dialog.css';

const roleSeparator = () => currentLanguage() === 'en' ? ', ' : '、';

function RoleIcon({ id }: { id: string }) {
  const Icon = roleIconOf(id);
  return <span className="seats-role-icon"><Icon size={18} aria-hidden="true" /></span>;
}
const ROLE_NAMES: Record<string, string> = {
  orchestrator: 'Orchestrator', product: 'Product', architect: 'Architect', designer: 'Designer', developer: 'Developer',
  reviewer: 'Reviewer', qa: 'QA / Tester', researcher: 'Researcher', devops: 'DevOps', security: 'Security',
  frontend: 'Frontend', backend: 'Backend', desktop: 'Desktop', database: 'Database', ai: 'AI', docs: 'Docs', performance: 'Performance', a11y: 'Accessibility',
  'game-designer': 'Game Designer', gameplay: 'Gameplay', 'engine-tools': 'Engine & Tools', 'game-qa': 'Game QA', 'tech-art': 'Tech Art', 'level-content': 'Level & Content',
};
const REFUSALS = {
  'unknown-model': '没有这个模型', unavailable: '不可用', same: '', effort: '这个模型不支持该强度', fast: '这个模型不能开快速', ultrafast: '这个模型不能开极速',
  'invalid-id': '模型名只能含字母、数字和 . : @ + / [ ] - _，以字母或数字开头，最多 160 个字符',
  'not-a-model': '这不是模型名，请填写具体的模型，例如 gpt-6.3-sol',
};
function catalogError(code: NonNullable<SeatsInfo['catalogErrors']>[AgentProvider], agent: string) {
  if (code === 'auth_required') return t('请登录 {agent} 以获取模型。', { agent });
  if (code === 'cli_outdated') return t('请升级 {agent} 以获取模型。', { agent });
  if (code === 'cli_required') return t('找不到 {agent}，请检查安装。', { agent });
  if (code === 'no_models') return t('{agent} 未返回可用模型。', { agent });
  return t('无法读取 {agent} 的模型。', { agent });
}
const agentOfIssue = (issue: SeatIssue) => 'family' in issue && issue.family
  ? adapterOf(issue.family)?.manifest.label ?? agentShortLabel(issue.family) : '';

// Several notes on one line: only the last keeps its full stop.
const joinSentences = (notes: string[]) => notes.map((note, i) => i < notes.length - 1 ? note.replace(/[。.]$/, '') : note).join(t('；'));

// Why a chosen seat cannot run right now and what to do, or how its speed or depth was adjusted. Never replaces the chosen model or effort.
function issueText(issue: SeatIssue) {
  const agent = agentOfIssue(issue);
  switch (issue.code) {
    case 'cli-missing': return t('无法运行：{agent} 未安装，请先安装后再使用，或改选其他模型。', { agent });
    case 'cli-unknown': return t('正在检查 {agent}…', { agent });
    case 'cli-outdated': return t('无法运行：{agent} 版本过低，请先在设置中升级，或改选其他模型。', { agent });
    case 'cli-incomplete': return t('无法运行：{agent} 安装不完整，请重新安装，或改选其他模型。', { agent });
    case 'cli-refused': return issue.reason ? t('无法运行：{reason}', { reason: issue.reason })
      : t('无法运行：{agent} 在当前环境不可用，请检查环境或改选其他模型。', { agent });
    case 'auth-required': return t('无法运行：{agent} 尚未登录，请先登录 {agent}，或改选其他模型。', { agent });
    case 'catalog-loading': return t('正在读取 {agent} 的模型列表，已保留你的选择。', { agent });
    case 'catalog-empty': return t('{agent} 未返回模型列表，已保留你的选择；请点击刷新模型列表或检查登录状态。', { agent });
    case 'catalog-error': return t('无法读取 {agent} 的模型列表，已保留你的选择；请点击刷新重试。', { agent });
    case 'model-unlisted': return t('此模型不在当前列表里，仍会保留你的选择；如启动失败，请刷新列表或更换模型。');
    case 'effort-unsupported':
      if (issue.substitute) return t('已调整：这个模型不支持所存的强度，实际使用 {substitute}', { substitute: effortWord(issue.substitute, t) });
      return issue.efforts?.length
        ? t('无法运行：这个模型不支持当前强度（支持：{efforts}），请改选强度或更换模型。', {
          efforts: issue.efforts.map(item => effortWord(item, t)).join(roleSeparator()),
        })
        : t('无法运行：这个模型不支持当前强度，请改选强度或更换模型。');
    case 'fast-unsupported': return issue.substitute === true
      ? t('已调整：这个模型不支持极速，实际使用快速') : t('已调整：这个模型不支持快速，已自动关闭');
  }
}

function issueShort(issue: SeatIssue) {
  const agent = agentOfIssue(issue);
  switch (issue.code) {
    case 'cli-missing': return t('{agent} 未安装', { agent });
    case 'cli-unknown': return t('正在检查 {agent}…', { agent });
    case 'cli-outdated': return t('{agent} 版本过低', { agent });
    case 'cli-incomplete': return t('{agent} 安装不完整', { agent });
    case 'cli-refused': return t('{agent} 不可用', { agent });
    case 'auth-required': return t('{agent} 未登录', { agent });
    case 'catalog-loading': return t('正在读取列表');
    case 'catalog-empty': return t('列表为空');
    case 'catalog-error': return t('读取列表失败');
    case 'model-unlisted': return t('不在最新列表');
    case 'effort-unsupported': return issue.substitute ? t('已调整 · {substitute}', { substitute: effortWord(issue.substitute, t) }) : t('强度不支持');
    case 'fast-unsupported': return issue.substitute === true ? t('已调整 · 已降为快速') : t('已调整 · 已关闭快速');
  }
}
const ageText = (at: number | null) => {
  const { unit, count } = ageOf(at, Date.now());
  return unit === 'never' ? t('未刷新') : unit === 'now' ? t('刚刚') : t(unit === 'min' ? '{count} 分钟前' : unit === 'hour' ? '{count} 小时前' : '{count} 天前', { count });
};

type Notice = { kind: 'info' | 'ok' | 'error'; text: string };
type Menu = { kind: 'model' | 'role'; slot: SlotId } & ReturnType<typeof menuPlacement>;
const inside = (node: unknown, target: unknown) => !!node && typeof (node as Node).contains === 'function' && (node as Node).contains(target as Node);
// The team cards after the lead, picked up anywhere but their controls (the model button drags its model instead), as
// the project cards are; the chart scrolls while a card is held near its edge.
const ROLE_CARDS: ReorderTarget = {
  slots: ':scope > [data-role-slot]', slotId: slot => slot.dataset.roleSlot!,
  item: target => {
    const card = target.closest<HTMLElement>('[data-role-slot] > .seats-team-card');
    return card && !target.closest('button, input, [role="menu"]') ? { element: card, id: card.dataset.seat! } : null;
  },
  area: container => container.closest<HTMLElement>('.seats-chart') ?? container,
};

function modelMenuItems(catalog: SeatModel[], selected: string | undefined, pick: (model: string) => void) {
  const current = selected && (aliasTarget(catalog, selected) ?? selected);
  return catalog.filter(row => !aliasTarget(catalog, row.model)).map(row => <button key={row.model} type="button" role="menuitemradio" className="seats-menu-item" aria-checked={row.model === current}
    data-assign={row.model} title={modelLabel(catalog, row.model, true)} disabled={!row.available} onClick={() => pick(row.model)}>
    <i className="seats-mk" data-family={row.family} />
    <span className="seats-menu-model">{modelLabel(catalog, row.model, true)}</span>
    <span className="seats-menu-details">
      {!row.available && <small>{row.reason}</small>}
      {row.listed === false && <small data-unlisted>{t('不在最新列表')}</small>}
      {row.available && row.listed !== false && row.model === current && <small>{t('当前')}</small>}
    </span>
  </button>);
}

type Tab = 'team' | 'library' | 'memory';

// counts: how much each tab holds; team memory has no number until it has been read.
function RoutingTabs({ tab, tabs, choose, counts }: { tab: Tab; tabs: Tab[]; choose: (tab: Tab) => void; counts: Partial<Record<Tab, number>> }) {
  const labels = { team: '团队', library: '角色库', memory: '团队记忆' };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = (tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length;
    const next = tabs[event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : index];
    choose(next);
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-routing-tab="${next}"]`)?.focus();
  };
  return <div className="seats-tabs" role="tablist" aria-label={t('模型路由')} onKeyDown={onKeyDown}>
    {tabs.map(id => <button key={id} type="button" className="seats-btn"
      id={`seats-${id}-tab`} data-routing-tab={id} role="tab" aria-selected={tab === id} tabIndex={tab === id ? 0 : -1}
      aria-controls={`seats-${id}-panel`} onClick={() => choose(id)}>{t(labels[id])}
      {counts[id] !== undefined && <span className="seats-tab-count">{counts[id]}</span>}</button>)}
  </div>;
}

function MenuHeader({ title, close }: { title: string; close: () => void }) {
  return <div className="seats-menu-head"><h3>{title}</h3>
    <button type="button" className="seats-btn is-icon" data-menu-close aria-label={t('关闭')} onClick={close}><X size={16} aria-hidden="true" /></button>
  </div>;
}

type SeatsDialogProps = {
  info: SeatsInfo; projectId?: string; terminalId?: string;
  onClose: () => void;
  onError: (message: string) => void;
  onSaved?: () => void;
};


// 模型列表 N 分钟前 ages while the dialog stays open with nothing new to draw: the dialog draws itself again when the soonest of those words
// change. This is the shared wakeAt (src/shared/useNow.ts) written out, since the routing dialog does not import the shared clocks.
export function useListAge(catalogAt: SeatsInfo['catalogAt']) {
  const [woken, wake] = useState(0), now = Date.now();
  const due = Math.min(...Object.values(catalogAt ?? {}).map(at => ageChange(at, now) ?? Infinity));
  useEffect(() => {
    if (!Number.isFinite(due)) return;
    const timer = setTimeout(() => wake(count => count + 1), Math.min(Math.max(0, due - Date.now()), 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [due, woken]);
}

type Snapshot = { config: RoutingConfig; digest: string | null };
type Write = { scope: Scope; config: RoutingConfig; base: string | null; digest?: string };

// A missing read or an incomplete file snapshot cannot supply a new base. Keep a newer watch result, including a deletion,
// or use the config and digest from the write together.
function afterWrite(now: SeatsInfo, next: SeatsInfo | null, { scope, config, base, digest }: Write): SeatsInfo {
  if (scope === 'template') return next ?? withSavedDigest(withTemplate(now, config), scope, digest);
  if (!digest || now.routing.remote) return next ?? withSavedDigest({ ...now, config }, scope, digest);
  if (next && (next.routing.digest || next.routing.state === 'absent' || next.routing.notice === 'file-deleted')) return next;
  if (now.routing.digest !== base && (now.routing.digest || now.routing.notice === 'file-deleted')) return now;
  return { ...(next ?? now), config, routing: { layer: 'file', state: 'trusted', remote: false, path: now.routing.path, digest, actions: [] } };
}

// The model list with the reason beside each model that cannot run. In an SSH project main sends the server's own lists,
// which every other window and the start use too. A failed read of a list takes nothing off it (ListNote says it may be out of date).
function pickableCatalog(info: SeatsInfo) {
  const unavailableReason = (family: AgentProvider) => info.remoteRefusals?.[family]
    ?? (info.cliStates?.[family] === 'unknown' ? t('正在检查 {agent}…', { agent: agentShortLabel(family) })
      : t('{agent} 未安装', { agent: agentShortLabel(family) }));
  return withInstalled(info.catalog, info.installed, unavailableReason).map(row => {
    if (listReadFailed(info, row.family)) return { ...row, available: true, reason: undefined };
    const error = info.catalogErrors?.[row.family], blocked = error === 'cli_required' || error === 'cli_outdated';
    return info.installed[row.family] && blocked ? { ...row, available: false, reason: catalogError(error, adapterOfModel(row.model).manifest.label) } : row;
  });
}

// Why a provider's list could not be read, and, where models known before are still offered, that they may be out of date.
function listNotes({ info, catalog, remoteRefusals }: ReturnType<typeof useCatalog>, family: AgentProvider): string[] {
  const { label, models: { catalogBackground } } = adapterOf(family)!.manifest, error = info.catalogErrors?.[family];
  const failed = listReadFailed(info, family), stale = failed && catalog.some(row => row.family === family && row.available);
  const told = stale ? error !== 'probe_failed' : failed || catalogBackground;
  const why = remoteRefusals[family] ?? (info.installed[family] && error && told ? catalogError(error, label) : null);
  return [...(why ? [why] : []), ...(stale ? [t('没能刷新 {agent} 的模型列表，这里显示的可能不是最新的。', { agent: label })] : [])];
}

function useCatalog({ info: given, projectId, terminalId }: SeatsDialogProps) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [scope, setScope] = useState<Scope>(() => startScope(given, projectId));
  const [refreshed, setRefreshed] = useState<SeatsInfo | null>(null);
  const [refreshing, setRefreshing] = useState<'dialog' | 'manual' | null>(null);

  const remote = given.routing?.remote === true;
  const reading = useRef<'dialog' | 'manual' | null>(null), queued = useRef(false), alive = useRef(true);
  const [moved, setMoved] = useState(() => given.defaultsMoved ?? []);
  const readVersion = useRef(0), shown = useRef({ version: 0, info: given });
  const rememberMoved = (next: SeatsInfo | null) => {
    if (alive.current && next?.defaultsMoved?.length) setMoved(next.defaultsMoved);
  };
  // Answers may come back out of order: one asked for before the answer on screen never takes its place.
  const show = (version: number, next: SeatsInfo) => {
    if (version < shown.current.version) return;
    shown.current = { version, info: next };
    setRefreshed(next);
  };
  // Returns the newest state known once this read is answered; nothing when it failed.
  const loadInfo = async (write?: Write) => {
    const version = ++readVersion.current;
    const next = await window.agentrix?.routingSeats?.(projectId ?? null, terminalId).catch(() => null) ?? null;
    rememberMoved(next);
    const snapshot = write ? afterWrite(shown.current.info, next, write) : next;
    if (!alive.current || !snapshot) return;
    show(version, snapshot);
    return shown.current.info;
  };
  useEffect(() => {
    alive.current = true;
    void refresh(true);
    const off = window.agentrix?.onRouting?.(() => { void loadInfo(); });
    return () => { alive.current = false; off?.(); };
  }, []);
  useEffect(() => { setRefreshed(null); rememberMoved(given); }, [given]);

  // whole: main's answer for the project. info: the same as the edited scope sees it.
  const whole = refreshed ?? given, info = infoFor(whole, scope);
  // What the dialog shows now, for a save that ends after the render that started it.
  const latest = useRef(whole);
  latest.current = whole;

  const catalog = pickableCatalog(info);
  const roles = whole.roles ?? [];
  const label = (model: string) => modelLabel(catalog, model);

  const refresh = async (opening = false) => {
    // The owner's click says at once that the lists are read, also while it waits for the opening read; the lists stay as they are until the answer.
    const asked = () => { if (!opening) { setRefreshing('manual'); setNotice({ kind: 'info', text: t('正在读取…') }); } };
    if (reading.current) { if (!opening) { queued.current = true; asked(); } return; }
    if (!window.agentrix?.refreshRouting) return;
    asked();
    reading.current = opening ? 'dialog' : 'manual';
    if (opening) setRefreshing('dialog');
    const version = ++readVersion.current;
    try {
      const next = await window.agentrix.refreshRouting(projectId ?? null, terminalId ?? null, opening ? 'dialog' : 'manual');
      // Main reports moves once. Keep the receipt even if another read wins the data refresh.
      rememberMoved(next);
      if (!alive.current) return;
      if (next) {
        show(version, next);
        if (!opening) setNotice({ kind: 'ok', text: t('模型列表已刷新') });
      }
      else if (!opening) setNotice({ kind: 'error', text: t('没有刷新：没有可用的座位信息') });
    } catch (error) {
      if (alive.current) setNotice({ kind: 'error', text: t('没有刷新：{message}', { message: error instanceof Error ? error.message : String(error) }) });
    } finally {
      reading.current = null;
      if (alive.current) { setRefreshing(null); if (queued.current) { queued.current = false; void refresh(); } }
    }
  };
  useListAge(info.catalogAt);
  return { info, whole, scope, setScope, latest, catalog, roles, label, notice, setNotice, refreshing, refresh, moved, alive, loadInfo,
    remoteRefusals: remote ? info.remoteRefusals ?? {} : {} };
}

// A pane of the project whose session main is moving to the saved settings, or whose last move failed and left the old ones running.
type PaneSwitch = { terminalId: string; sessionId: string | null; state: SwitchState };
const paneSwitch = ({ id, nativeRuntimeSessionId, switchState: state }: ProjectTerminal): PaneSwitch[] =>
  state && (state.phase !== 'stable' || state.outcome === 'failed') ? [{ terminalId: id, sessionId: nativeRuntimeSessionId ?? null, state }] : [];

// What the running sessions did with a save, as main's workspace state tells it: a written file says only that the settings are saved. Nothing
// here starts a switch; 重试切换 asks main again for the failed ones it takes a retry for (main gives those a request id).
function usePaneSwitches(projectId: string | undefined, setNotice: (notice: Notice | null) => void) {
  const [panes, setPanes] = useState<PaneSwitch[]>([]), [retrying, setRetrying] = useState(false);
  useEffect(() => {
    const api = window.agentrix;
    if (!projectId || !api?.getState) return;
    let alive = true, pushed = false;
    const take = (workspace: Workspace) => {
      const next = workspace.projects.find(project => project.id === projectId)?.terminals.flatMap(paneSwitch) ?? [];
      if (alive) setPanes(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    };
    const off = api.onState?.(workspace => { pushed = true; take(workspace); });
    void api.getState().then(result => { if (!pushed && result.ok) take(result.value); }, () => {});
    return () => { alive = false; off?.(); };
  }, [projectId]);
  const moving = panes.filter(pane => pane.state.phase !== 'stable'), failed = panes.filter(pane => pane.state.phase === 'stable');
  const retryable = failed.filter(pane => pane.sessionId && pane.state.requestId);
  const retry = async () => {
    const bridge = nativeBridge();
    if (!bridge || retrying) return;
    setRetrying(true); setNotice(null);
    const answers = await Promise.all(retryable.map(({ terminalId, sessionId, state: { changeId, requestId } }) =>
      bridge.answer(terminalId, sessionId!, requestId!, { switch: { changeId, requestId: requestId!, action: 'retry' } })
        .catch(error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }))));
    setRetrying(false);
    const refused = answers.find(answer => !answer.ok);
    if (refused && !refused.ok) setNotice({ kind: 'error', text: t('没能重试切换：{message}', { message: refused.error }) });
    else if (answers.some(answer => answer.ok && !(answer.value as { accepted?: boolean } | null)?.accepted)) {
      setNotice({ kind: 'error', text: t('会话或路由已变化，请查看当前模型路由。') });
    }
  };
  return { moving: moving.length, failed: failed.length, retryable: retryable.length > 0, retrying, retry };
}

// batch: the last roles added, removed or set together, which 撤回这批 takes back while they are not saved.
type ScopeDraft = { config: RoutingConfig; base: Snapshot; editing?: boolean; batch?: Batch | null };
type Drafts = Partial<Record<Scope, ScopeDraft>>;
type Conflicts = Partial<Record<Scope, boolean>>;
type Sending = { scope: Scope; config: RoutingConfig; result: ReturnType<typeof saveSeats> } | null;

const changedText = (info: SeatsInfo, scope: Scope) => scope === 'template' || info.routing.remote
  ? t('这份设置已在别处改过，请重新载入后再改。') : routingError({ code: 'file-changed' });

// How many roles, with the mode and the order, differ between two cleaned drafts.
function differences(a: RoutingConfig, b: RoutingConfig) {
  const ids = new Set([...Object.keys(a.roles), ...Object.keys(b.roles)]);
  return [...ids].filter(id => !sameRoleConfig(a.roles[id], b.roles[id])).length + Number(!!a.conductor !== !!b.conductor)
    + Number(String(a.order ?? '') !== String(b.order ?? ''));
}

// A draft's unsaved changes: against what is on its way to main while a save runs, else against what is saved.
function unsavedIn(info: SeatsInfo, draft?: ScopeDraft, sending?: RoutingConfig) {
  if (!draft) return 0;
  return differences(cleanDraft(info, draft.config), sending ?? cleanDraft(info, draft.base.config));
}

// An older team file may still hold a role's fresh setting: the draft starts without it, so it is no change and the next save leaves it out.
function editedConfig(info: SeatsInfo, scope: Scope): RoutingConfig {
  const config = configFor(info, scope), roles = Object.entries(config.roles).flatMap(([id, role]) => {
    const { fresh, ...rest } = role as RoleConfig & { fresh?: boolean };
    return Object.keys(rest).length ? [[id, rest] as const] : [];
  });
  return { ...config, roles: Object.fromEntries(roles) };
}

// The editor still holds the displayed role even if the rest of the draft just finished saving. A batch that undid itself (roles added, then
// removed) changes nothing to save and can still be taken back.
function keepDraft(info: SeatsInfo, draft: ScopeDraft) {
  return draft.editing || draft.batch || unsavedIn(info, draft) ? draft : undefined;
}

// Saves the scope's draft, and holds a close asked for meanwhile until main answers: saved, the dialog goes; not saved, it stays with the
// draft and the reason. `stay` takes that close back: the owner went on editing.
function useSave(source: ReturnType<typeof useCatalog>, setDrafts: (change: (previous: Drafts) => Drafts) => void, { projectId, onError, onSaved, onClose }: SeatsDialogProps) {
  const { latest, alive, setNotice, loadInfo } = source;
  const [sending, setSending] = useState<Sending>(null), [conflicts, setConflicts] = useState<Conflicts>({});
  const setConflict = (scope: Scope, changed: boolean) => setConflicts(previous => ({ ...previous, [scope]: changed }));
  const [slow, setSlow] = useState(false), [discarding, setDiscarding] = useState(false);
  const leaving = useRef(false), detached = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const watch = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSlow(true), 8000);
  };
  const stay = () => { leaving.current = false; };
  const leave = () => {
    setDiscarding(false);
    if (sending && !slow) { leaving.current = true; return; }
    if (sending) {
      detached.current = true;
      // A successful write may already be waiting on a read that never finishes.
      void sending.result.then(result => { if (result.ok) onSaved?.(); });
    }
    onClose();
  };
  const send = async (scope: Scope, config: RoutingConfig, draft: ScopeDraft) => {
    setNotice(null);
    const base = draft.base.digest;
    setDrafts(previous => ({ ...previous, [scope]: draft }));
    const request = saveSeats(window.agentrix, scope, projectId ?? null, config, base);
    setSending({ scope, config, result: request });
    watch();
    const result = await request;
    const changed = !result.ok && result.error?.code === 'file-changed';
    const failure = result.ok ? '' : t('没有保存：{message}', { message: changed ? changedText(latest.current, scope)
      : result.error ? routingError(result.error) : result.message });
    let loaded: SeatsInfo | undefined;
    if (result.ok && alive.current && !detached.current && !leaving.current) {
      watch();
      loaded = await loadInfo({ scope, config, base, digest: result.digest });
    }
    clearTimeout(timer.current);
    if (!alive.current || detached.current) { if (failure) onError(failure); return; }
    if (result.ok && leaving.current) { onClose(); return; }
    if (!result.ok) {
      stay();
      setNotice({ kind: 'error', text: failure });
    }
    setConflict(scope, changed);
    // Edits made while the save ran are weighed against the settings main answered with, not those on screen when it began.
    const info = infoFor(loaded ?? latest.current, scope);
    setDrafts(previous => {
      const current = previous[scope];
      if (!current) return previous;
      const batch = current.batch === draft.batch ? null : current.batch;
      const updated = result.ok ? { ...current, batch, base: { config, digest: result.digest ?? base } } : current;
      return { ...previous, [scope]: keepDraft(info, updated) };
    });
    setDiscarding(false);
    setSlow(false);
    setSending(null);
  };
  return { sending, conflicts, setConflict, send, leave, stay, slow, discarding, setDiscarding };
}

function useDraft(source: ReturnType<typeof useCatalog>, props: SeatsDialogProps) {
  const { info, whole, scope, setScope, catalog, alive, setNotice, loadInfo } = source;
  const [drafts, setDrafts] = useState<Drafts>({});
  const { sending, conflicts, setConflict, send, leave, stay, slow, discarding, setDiscarding } = useSave(source, setDrafts, props);
  const original = editedConfig(info, scope);
  const current = drafts[scope] ?? { config: original, base: { config: original, digest: savedDigest(info, scope) } };
  const { config } = current;
  // A watch can see our own write before its reply identifies the new digest.
  const stale = !!conflicts[scope] || sending?.scope !== scope && current.base.digest !== savedDigest(info, scope);
  const held = useRef<Partial<Record<Scope, Record<SlotId, Seat[]>>>>({});
  const roles = draftRoles(info, config), working = resolveDraftSeats(info.defaults, roles, config, catalog), baseline = baselineFor(info, scope);
  // The seats main judged: its issues are the project's, never the template's beside it.
  const accepted = scope === 'project' ? baseline : baselineFor(info, 'project');
  const enabled = roles.filter(role => role.enabled), live = Object.fromEntries(enabled.flatMap(role => working[role.id] ? [[role.id, working[role.id]]] : []));
  const team = enabled.filter(role => role.kind !== 'lead').map(role => role.id);
  const clean = cleanDraft(info, config);
  const changes = (key: Scope) => unsavedIn(infoFor(whole, key), drafts[key], sending?.scope === key ? sending.config : undefined);
  const unsaved = { project: changes('project'), template: changes('template') };
  const count = unsaved[scope], dirty = count > 0;
  const teamError = checkTeamRules(roles);
  // As main does, a save judges only the choices the roles hold themselves: one that follows another role's model has none.
  const refusal = firstRefusal(Object.fromEntries(Object.entries(live).filter(([id]) => config.roles[id]?.model)), catalog, original.roles);
  const createFile = scope === 'project' && !info.routing.remote && info.routing.state === 'absent';
  const { state: routingState, actions } = info.routing;
  const mayOverwrite = scope === 'template' || routingState === 'trusted' || routingState === 'absent' ||
    routingState === 'rejected' && actions.includes('overwrite');
  const setConfig = (next: RoutingConfig, editing = false, batch = current.batch) => {
    stay();
    const draft = { config: next, base: current.base, editing, batch };
    const kept = sending?.scope === scope ? draft : keepDraft(info, draft);
    if (!kept) setConflict(scope, false);
    setDrafts(previous => ({ ...previous, [scope]: kept }));
  };
  // The seat the owner set (`slot`) becomes its role's own choice, and the one it replaces is held for going back to that model.
  const setDraft = (next: SeatMap, slot?: SlotId) => {
    if (slot) hold([slot]);
    setConfig(updateDraftSeats(config, working, next, slot));
  };
  const heldSeats = (slot: SlotId) => held.current[scope]?.[slot] ?? [];
  const hold = (slots: SlotId[]) => {
    held.current[scope] = { ...held.current[scope], ...Object.fromEntries(slots.map(slot => [slot, keepSeat(heldSeats(slot), working[slot])])) };
  };
  const reset = () => {
    held.current[scope] = {};
    setConfig({ roles: {} }, false, null);
    setDiscarding(false);
    setNotice({ kind: 'info', text: t('草稿已恢复默认设置') });
  };
  const reload = async () => {
    if (!await loadInfo() || !alive.current) return;
    setDrafts(previous => previous[scope] === drafts[scope] ? { ...previous, [scope]: undefined } : previous);
    held.current[scope] = {};
    setConflict(scope, false);
    setNotice({ kind: 'ok', text: t('已重新载入配置') });
  };
  const save = async () => {
    if ((dirty || createFile) && !stale && !refusal && !teamError && !sending && mayOverwrite) await send(scope, clean, current);
  };
  return {
    baseline, accepted, working, roles, config, enabled, team, dirty, count, refusal, teamError, scope, batch: current.batch, saving: !!sending, createFile, mayOverwrite, stale, reload,
    unsaved, hasDrafts: unsaved.project + unsaved.template > 0,
    canReset: Object.keys(clean.roles).length > 0 || !!clean.conductor || !!clean.order,
    discardShown: discarding, setDiscarding, setDraft, heldSeats, hold, setConfig, changeScope: setScope, reset, save, stay, leave, slow,
  };
}

function routingNames(source: ReturnType<typeof useCatalog>, draft: ReturnType<typeof useDraft>) {
  // A temporary replica's memory entries (developer#2) name its base role with the number: 开发 #2.
  const seatName = (id: SeatId) => {
    const base = baseSeatId(id), role = draft.roles.find(item => item.id === base) ?? source.roles.find(item => item.id === base);
    return role ? formatReplicaName(roleName(role), replicaOfSeat(id)) : id;
  };
  return { seatName };
}

function usePanels({ hasDrafts, discardShown, setDiscarding, leave, slow, stay }: ReturnType<typeof useDraft>) {
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  const [nowOpen, setNowOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const nowBox = useRef<HTMLDivElement>(null), nowButton = useRef<HTMLButtonElement>(null), paletteBox = useRef<HTMLElement>(null), paletteButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!nowOpen && !paletteOpen) return;
    const outside = (event: Event) => {
      if (nowOpen && !inside(nowBox.current, event.target) && !inside(nowButton.current, event.target)) setNowOpen(false);
      if (paletteOpen && !inside(paletteBox.current, event.target) && !inside(paletteButton.current, event.target)) setPaletteOpen(false);
    };
    document.addEventListener('mousedown', outside, true);
    return () => document.removeEventListener('mousedown', outside, true);
  }, [nowOpen, paletteOpen]);
  const dialog = useRef<HTMLDivElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const beforeDiscard = useRef<HTMLElement | null | undefined>(undefined);
  // Focus moves in the commit that adds the dialog: a passive effect waits for its first paint, and a key pressed
  // meanwhile reaches the button behind it (Escape then leaves the dialog open).
  useLayoutEffect(() => { dialog.current?.focus(); }, []);
  useEffect(() => {
    if (discardShown) { keepButton.current?.focus({ preventScroll: true }); return; }
    const previous = beforeDiscard.current, panel = dialog.current;
    beforeDiscard.current = undefined;
    if (previous === undefined || !panel) return;
    if (previous && panel.contains(previous)) {
      previous.focus({ preventScroll: true });
      if (document.activeElement === previous) return;
    }
    (panel.querySelector<HTMLElement>('button:not(:disabled)') ?? panel).focus({ preventScroll: true });
  }, [discardShown]);
  // A focused button that becomes disabled or goes away with any change (保存路由, a retired role's 停用) leaves the focus on the page, where Esc and Tab miss the dialog.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (active && (active === document.body || active.matches(':disabled'))) dialog.current?.focus({ preventScroll: true });
  });
  // Closing with an unsaved draft asks once, inline.
  const close = () => {
    if (!slow && (!hasDrafts || discardShown)) { leave(); return; }
    if (discardShown) return;
    stay();
    const panel = dialog.current, active = document.activeElement;
    beforeDiscard.current = panel && active !== panel && panel.contains(active) ? active as HTMLElement : null;
    setDiscarding(true);
  };
  return { nowOpen, setNowOpen, paletteOpen, setPaletteOpen, nowBox, nowButton, paletteBox, paletteButton, folds, setFolds, dialog, keepButton, close };
}

function useMenu({ catalog }: ReturnType<typeof useCatalog>, { setNowOpen }: ReturnType<typeof usePanels>) {
  const [menu, setMenu] = useState<Menu | null>(null);
  const [custom, setCustom] = useState<CustomText | null>(null);
  const [modelFolds, setModelFolds] = useState<Record<string, boolean>>({});
  const menuBox = useRef<HTMLDivElement>(null), opener = useRef<HTMLElement | null>(null);
  const itemSelector = ':is([role="menuitemradio"], [role="menuitem"]):not(:disabled)';
  useEffect(() => {
    if (!menu) return;
    const items = Array.from(menuBox.current?.querySelectorAll<HTMLElement>(itemSelector) ?? []);
    const first = items.find(item => item.getAttribute('aria-checked') === 'true') ?? items[0];
    const target = first ?? menuBox.current?.querySelector<HTMLElement>('[data-menu-close]');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [menu?.slot, menu?.kind]);
  // A click anywhere outside the open menu (and not on the button that opened it, which toggles it) closes it.
  useEffect(() => {
    if (!menu) return;
    const outside = (event: Event) => { if (!inside(menuBox.current, event.target) && !inside(opener.current, event.target)) closeMenu(); };
    document.addEventListener('mousedown', outside, true);
    window.addEventListener('resize', closeMenu);
    return () => {
      document.removeEventListener('mousedown', outside, true);
      window.removeEventListener('resize', closeMenu);
    };
  }, [menu?.slot, menu?.kind]);
  // The same button again closes its menu; another button moves it.
  const openMenu = (slot: SlotId, button: HTMLElement, kind: Menu['kind'] = 'model') => {
    if (menu?.slot === slot && menu.kind === kind) { closeMenu(); return; }
    const box = button.getBoundingClientRect();
    opener.current = button;
    setCustom(null);
    setModelFolds({});
    const rows = kind === 'model' ? catalog.length : 8;
    setNowOpen(false);
    setMenu({ kind, slot, ...menuPlacement({ left: box.left, top: box.top, bottom: box.bottom }, { width: window.innerWidth, height: window.innerHeight }, rows) });
  };
  const closeMenu = () => { setMenu(null); setCustom(null); opener.current?.focus({ preventScroll: true }); };
  const menuKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(itemSelector));
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    event.preventDefault();
    const next = items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length];
    next.focus({ preventScroll: true });
    next.scrollIntoView?.({ block: 'nearest' });
  };
  return { menu, setMenu, custom, setCustom, menuBox, openMenu, closeMenu, menuKeys, modelFolds, setModelFolds };
}

function ProviderMark({ family }: { family: AgentProvider }) {
  const Logo = roleBrandIcons[family];
  return Logo ? <Logo size={12} /> : <i className="seats-mk" data-family={family} aria-hidden="true" />;
}

function choiceActions(
  source: ReturnType<typeof useCatalog> & ReturnType<typeof routingNames>, draft: ReturnType<typeof useDraft>, popup: ReturnType<typeof useMenu>,
) {
  const { info, label, seatName, catalog, setNotice } = source;
  const { working, setDraft, heldSeats, setDiscarding } = draft;
  const { custom, setCustom, closeMenu } = popup;
  const modelReason = (slot: SlotId, model?: string) => model && draft.enabled.some(role => role.id === slot && role.kind === 'lead')
    && !canLead(adapterOfModel(model).manifest) ? t('此 CLI 当前只能用于被派出的角色。') : undefined;
  const refusalText = (result: Extract<Edit, { ok: false }>, model: string) => {
    if (result.reason === 'same') return null;
    if (result.reason === 'unavailable') return t('{model}（{reason}）不能放入座位', { model: label(model), reason: modelRow(catalog, model)?.reason ?? t(REFUSALS.unavailable) });
    return t(REFUSALS[result.reason]);
  };
  // The model a role shows by default, picked: nothing changes on screen, and the role now keeps it.
  const chosen = (result: Edit, slot: SlotId): Edit =>
    !result.ok && result.reason === 'same' && !draft.config.roles[slot]?.model ? { ok: true, map: working } : result;
  const apply = (result: Edit, success: string, model = '', slot?: SlotId) => {
    if (result.ok) { setDraft(result.map, slot); setDiscarding(false); setNotice({ kind: 'info', text: success }); return; }
    const text = refusalText(result, model);
    if (text) setNotice({ kind: 'error', text });
  };
  const assigned = (result: Edit, slot: SlotId, model: string) => {
    const seat = getSlot(working, slot), notes = result.ok && seat ? fitNotes(catalog, { ...seat, fast: runningFast(info, seat) }, result.map[slot]) : [];
    apply(result, [t('草稿 · {seat} 换成 {model}', { seat: seatName(slot), model: label(model) }), ...notes].join(t('；')), model, slot);
  };
  const assign = (slot: SlotId, model: string) => {
    const reason = modelReason(slot, model);
    if (reason) { setNotice({ kind: 'error', text: reason }); return; }
    assigned(chosen(assignModel(working, slot, model, catalog, heldSeats(slot)), slot), slot, model);
  };
  const swap = (from: SlotId, slot: SlotId) => {
    const reason = modelReason(from, getSlot(working, slot)?.model) ?? modelReason(slot, getSlot(working, from)?.model);
    if (reason) { setNotice({ kind: 'error', text: reason }); return; }
    const swapped = swapSlots(working, from, slot, catalog);
    // Each model takes along the speed it runs at: one saved but shown as off could not be turned off in its new role.
    const moved = (id: SlotId): SeatMap => swapped.ok ? { [id]: { ...swapped.map[id], fast: runningFast(info, swapped.map[id]) } } : {};
    const result: Edit = swapped.ok ? { ok: true, map: { ...swapped.map, ...moved(from), ...moved(slot) } } : swapped;
    // A place that cannot keep its Ultracode with the other model says so.
    const lost = result.ok ? [from, slot].flatMap(id => fitNotes(catalog, { ...result.map[id], ultracode: working[id]?.ultracode }, result.map[id])) : [];
    apply(result, [t('草稿 · {first} 与 {second} 互换了模型', { first: seatName(from), second: seatName(slot) }), ...lost].join(t('；')));
  };
  const drop = (slot: SlotId, model: string, from: SlotId | null) => { if (from) swap(from, slot); else assign(slot, model); };
  // 其他模型…: a refused id stays in the box with its reason; an accepted one is assigned like a listed model.
  const submitCustom = (slot: SlotId) => {
    const model = (custom?.text ?? '').trim();
    const reason = modelReason(slot, model);
    if (reason) { setCustom({ text: model, error: reason }); return; }
    const result = chosen(assignCustom(working, slot, model, catalog, heldSeats(slot)), slot);
    if (!result.ok && result.reason !== 'same') { setCustom({ text: model, error: refusalText(result, model) ?? '' }); return; }
    assigned(result, slot, model);
    closeMenu();
  };
  const edit = (result: Edit, slot: SlotId) => { if (result.ok) { setDraft(result.map, slot); setDiscarding(false); } };
  return { assign, drop, submitCustom, edit, refusalText };
}

const ghostAt = ({ x, y }: { x: number; y: number }) => `translate(${x}px, ${y}px)`;

function useModelDrag(catalog: SeatModel[], drop: ReturnType<typeof choiceActions>['drop']) {
  const [over, setOver] = useState<SlotId | null>(null);
  // The lifted model renders once; the pointer moves its ghost through the ref, once a frame, without drawing the dialog again.
  const [ghost, setGhost] = useState<string | null>(null);
  const ghostBox = useRef<HTMLSpanElement>(null), pointer = useRef({ x: 0, y: 0 });
  const clear = useRef<(() => void) | null>(null);
  useEffect(() => () => clear.current?.(), []);
  const dragged = useRef(false);
  const slotAt = (x: number, y: number) => document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-slot]')?.dataset.slot;
  // A token lifts after 5px of travel; the seat under the pointer when it is released takes it (a palette model replaces, a seat's model swaps).
  const startDrag = (event: ReactPointerEvent, model: string, from: SlotId | null) => {
    clear.current?.();
    dragged.current = false;
    if (event.button || !from && !isAvailable(catalog, model)) return;
    const origin = { x: event.clientX, y: event.clientY, moved: false };
    let frame = 0;
    const paint = () => {
      frame = 0;
      if (ghostBox.current) ghostBox.current.style.transform = ghostAt(pointer.current);
      setOver(slotAt(pointer.current.x, pointer.current.y) ?? null);
    };
    const move = (next: PointerEvent) => {
      if (!origin.moved && Math.hypot(next.clientX - origin.x, next.clientY - origin.y) < 5) return;
      pointer.current = { x: next.clientX, y: next.clientY };
      if (!origin.moved) { origin.moved = true; dragged.current = true; setGhost(model); }
      frame ||= requestAnimationFrame(paint);
    };
    const end = (next: PointerEvent, cancelled: boolean) => {
      clear.current?.();
      setGhost(null); setOver(null);
      const slot = origin.moved && !cancelled ? slotAt(next.clientX, next.clientY) : undefined;
      if (slot && slot !== from) drop(slot, model, from);
    };
    const up = (next: PointerEvent) => end(next, false), cancel = (next: PointerEvent) => end(next, true);
    clear.current = () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      clear.current = null;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  };
  return { over, ghost, ghostBox, pointer, startDrag, dragged };
}

type EditorState = { id: string; initial: RoleConfig; existing?: TeamRole; idLocked?: boolean };

function useRoleActions(source: ReturnType<typeof useCatalog>, draft: ReturnType<typeof useDraft>, { dialog }: ReturnType<typeof usePanels>) {
  const [editor, setEditor] = useState<EditorState | null>(null);
  const opener = useRef<HTMLElement | null | undefined>(undefined);
  // A removed role can come back: no new one takes its id.
  const taken = [...new Set([
    ...Object.keys(draft.config.roles), ...Object.keys(draft.batch?.before ?? {}), ...Object.keys(source.info.template.roles), ...Object.keys(source.whole.config?.roles ?? {}),
    ...(source.info.currentRoles ?? []).map(role => role.id),
  ])];
  const open = (next: EditorState) => {
    if (!editor) opener.current = document.activeElement as HTMLElement | null;
    draft.setConfig(draft.config, true);
    setEditor(next);
  };
  useEffect(() => {
    if (editor || opener.current === undefined) return;
    const target = opener.current?.isConnected ? opener.current : dialog.current;
    target?.focus({ preventScroll: true });
    opener.current = undefined;
  }, [editor]);
  const close = () => { draft.setConfig(draft.config); setEditor(null); };
  const edit = (role: TeamRole) => {
    const raw = draft.config.roles[role.id];
    const savedSeat = role.source === 'custom' ? seatOf(raw, false, source.catalog) : undefined;
    open({
      id: role.id, existing: role, idLocked: Object.hasOwn(configFor(source.info, draft.scope).roles, role.id),
      initial: role.source === 'custom' ? { ...raw, ...(savedSeat && { model: savedSeat.model, effort: savedSeat.effort }) }
        : { name: role.name, definition: roleDefinition(role) },
    });
  };
  // 新建角色 starts blank in the editor.
  const create = () => {
    open({ id: nextRoleId('role', taken), initial: { name: '', definition: blankDefinition(), enabled: true } });
  };
  // A numbered, enabled copy of a role in `config`, right after `after`. A copy of a shipped role inherits the model from it; a project role
  // passes its own model on.
  const copied = (config: RoutingConfig, from: TeamRole, after: SeatId) => {
    const id = copyId(from, [...taken, ...Object.keys(config.roles)]), own = config.roles[from.id];
    const seat = from.source === 'custom' ? seatOf(own, false, source.catalog) : undefined;
    const value = spawnRole(id, from, draftRoles(source.info, config), seat && { ...seat, fast: runningFast(source.info, seat) });
    const at = config.order?.indexOf(after) ?? -1;
    const order = at < 0 ? config.order : [...config.order!.slice(0, at + 1), id, ...config.order!.slice(at + 1)];
    return { id, name: value.name ?? id, config: { ...config, roles: { ...config.roles, [id]: value }, ...(order && { order }) } };
  };
  // 派遣同角色 adds one copy without opening the editor.
  const spawn = (from: TeamRole) => {
    const { name, config } = copied(draft.config, from, from.id);
    draft.setConfig(config);
    source.setNotice({ kind: 'info', text: t('草稿 · 已派遣 {seat}', { seat: name }) });
  };
  const setBatch = (kind: Batch['kind'], names: string[], config: RoutingConfig) => {
    source.setNotice(null);
    draft.setConfig(config, false, batchOf(kind, names, draft, config));
  };
  // The library's ticked roles in one change: a role that is off joins the team itself, the rest of its number are copies.
  const addMany = (picks: RolePick[]) => {
    const names: string[] = [];
    let { config } = draft;
    for (const { role, count } of picks) {
      let after = role.id;
      if (!role.enabled) {
        config = { ...config, roles: { ...config.roles, [role.id]: { ...config.roles[role.id], enabled: true } } };
        names.push(roleName(role));
      }
      for (let left = role.enabled ? count : count - 1; left > 0; left--) {
        const copy = copied(config, role, after);
        config = copy.config; after = copy.id;
        names.push(copy.name);
      }
    }
    if (names.length) setBatch('add', names, config);
  };
  const room = (picks: RolePick[]) => roomFor(picks, { enabled: draft.enabled, working: draft.working, catalog: source.catalog, taken,
    remote: draft.scope === 'project' && source.info.routing.remote });
  const removeMany = (roles: TeamRole[]) => {
    const gone = roles.filter(role => !role.locked.includes('enabled'));
    if (gone.length) setBatch('remove', gone.map(roleName), withoutRoles(draft.config, gone));
  };
  const setModels = ({ changed, config }: ModelPlan) => {
    draft.hold(changed.map(({ role }) => role.id));
    setBatch('set', changed.map(({ role }) => roleName(role)), config);
  };
  const undo = () => {
    if (!draft.batch) return;
    draft.setConfig(undoBatch(draft.config, draft.batch), false, null);
    source.setNotice({ kind: 'info', text: t('草稿 · 已撤回这批改动') });
  };
  const change = (role: TeamRole, value: RoleConfig) => draft.setConfig({
    ...draft.config, roles: { ...draft.config.roles, [role.id]: { ...draft.config.roles[role.id], ...value } },
  });
  const save = (id: string, value: RoleConfig) => {
    const roles = { ...draft.config.roles, [id]: value };
    const renamed = editor?.existing && editor.existing.id !== id ? editor.existing.id : undefined;
    if (renamed) delete roles[renamed];
    // A renamed role keeps that card's place.
    const order = draft.config.order?.map(item => item === renamed ? id : item);
    draft.setConfig({ ...draft.config, roles, ...(order && { order }) }, false, renamed && draft.batch ? renamedBatch(draft.batch, renamed, id) : draft.batch);
    setEditor(null);
  };
  const remove = (role: TeamRole) => {
    const roles = { ...draft.config.roles };
    delete roles[role.id];
    draft.setConfig({ ...draft.config, roles });
  };
  const arrange = (order: SeatId[]) => draft.setConfig({ ...draft.config, order });
  // 前移 / 后移: the keyboard's way to reorder, one place at a time.
  const move = (role: TeamRole, step: -1 | 1) => {
    const order = moveRole(draft.team, role.id, step);
    if (!order) return;
    arrange(order);
    source.setNotice({ kind: 'info', text: t('草稿 · {seat} 移到第 {index} 位', { seat: roleName(role), index: order.indexOf(role.id) + 1 }) });
  };
  return { editor, taken, close, edit, create, spawn, room, addMany, removeMany, setModels, undo, change, save, remove, arrange, move };
}

type Selecting = { ids: SeatId[]; anchor: SeatId | null; asking: Asking | null };

// 选择: the members picked to go or be set together. It ends when the team is out of sight; the orchestrator is never among them.
function useTeamSelection({ team, config }: ReturnType<typeof useDraft>, { dialog }: ReturnType<typeof usePanels>, shown: boolean): TeamSelection {
  const [selecting, setSelecting] = useState<Selecting | null>(null);
  const on = !!selecting && shown && !!config.conductor && team.length > 0;
  const ids = on ? team.filter(id => selecting.ids.includes(id)) : [], asking = on && ids.length ? selecting.asking : null;
  const step = asking ? 2 : on ? 1 : 0, before = useRef(step), asked = useRef<Asking>('remove');
  useEffect(() => {
    const back = step < before.current, panel = dialog.current, active = document.activeElement;
    before.current = step;
    if (asking) asked.current = asking;
    if (selecting && !on) setSelecting(null);
    // The part that held the focus is gone with its step: the button that led there takes it.
    if (!back || !panel || active !== panel && active !== document.body) return;
    const target = panel.querySelector<HTMLElement>(on ? `[data-batch-${asked.current}]` : '[data-team-select]') ?? panel.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    target?.focus({ preventScroll: true });
  }, [step, selecting, on, asking]);
  const set = (patch: Partial<Selecting>) => setSelecting(previous => previous && { ...previous, ...patch });
  return {
    on, ids, asking, toggle: () => setSelecting(on ? null : { ids: [], anchor: null, asking: null }),
    pick: (id, shift) => set({ ids: pickRange(team, ids, selecting?.anchor ?? null, id, shift), anchor: id }),
    all: () => set({ ids: team }), clear: () => set({ ids: [], anchor: null }), ask: asking => set({ asking }), cancel: () => set({ asking: null }),
  };
}

function useReviewCooldown(visible: boolean, digest: string | null) {
  const previous = useRef({ visible, digest });
  const [cooling, setCooling] = useState(false);
  const changedNow = visible && previous.current.visible && previous.current.digest !== digest;
  useEffect(() => {
    previous.current = { visible, digest };
    setCooling(changedNow);
    if (!changedNow) return;
    const timer = setTimeout(() => setCooling(false), 1000);
    return () => clearTimeout(timer);
  }, [visible, digest]);
  return visible && (changedNow || cooling);
}

function useRoutingReview(source: ReturnType<typeof useCatalog>, draft: ReturnType<typeof useDraft>, projectId?: string) {
  const [opened, setOpened] = useState(false), [raw, setRaw] = useState(false), [busy, setBusy] = useState(false);
  const routing = source.info.routing, digest = routing.digest;
  useEffect(() => { setRaw(false); }, [digest, draft.scope]);
  useEffect(() => { setOpened(false); }, [draft.scope]);
  const reviewable = routing.state === 'pending' || routing.state === 'invalid' || opened && routing.state === 'rejected';
  const visible = draft.scope === 'project' && !routing.remote && reviewable;
  const refreshed = useReviewCooldown(visible, digest);
  const act = async (action: RoutingAction) => {
    if (!projectId || busy || refreshed) return;
    setBusy(true);
    try {
      const result = await resolveRouting(window.agentrix, projectId, routing, action);
      await source.loadInfo();
      if (!source.alive.current || !result) return;
      if (!result.ok) source.setNotice({ kind: 'error', text: routingError(result) });
      else { setOpened(false); setRaw(false); source.setNotice(null); }
    } catch (error) {
      if (source.alive.current) source.setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (source.alive.current) setBusy(false);
    }
  };
  const close = () => { setOpened(false); setRaw(false); };
  return { visible, open: () => setOpened(true), close, raw, toggle: () => setRaw(!raw), busy, refreshed, act };
}

function useDialogState(props: SeatsDialogProps) {
  const [memoryUnsaved, setMemoryUnsaved] = useState(false);
  const catalog = useCatalog(props), seatDraft = useDraft(catalog, props), draft = { ...seatDraft, hasDrafts: seatDraft.hasDrafts || memoryUnsaved }, switches = usePaneSwitches(props.projectId, catalog.setNotice);
  const source = { ...catalog, ...routingNames(catalog, draft) };
  const panels = usePanels(draft), popup = useMenu(source, panels);
  const roles = useRoleActions(source, draft, panels), review = useRoutingReview(source, draft, props.projectId);
  useEffect(() => {
    if (!review.visible) return;
    popup.setMenu(null);
  }, [review.visible]);
  const edits = choiceActions(source, draft, popup), drag = useModelDrag(source.catalog, edits.drop);
  const [tab, setTab] = useState<Tab>('team'), [memoryCount, setMemoryCount] = useState<number>();
  const switchTab = (next: Tab) => {
    popup.setMenu(null); panels.setPaletteOpen(false);
    if (next === 'memory') panels.setNowOpen(false);
    setTab(next);
  };
  const reorder = useReorder(!!draft.config.conductor && tab === 'team' && !review.visible, draft.scope, draft.team,
    ids => { roles.arrange(ids); return Promise.resolve(); }, ROLE_CARDS);
  const selection = useTeamSelection(draft, panels, tab === 'team' && !review.visible);
  const { dialog, nowOpen, nowButton, paletteOpen, paletteButton, setNowOpen, setPaletteOpen, close } = panels;
  const { menu, closeMenu } = popup;
  const { discardShown, setDiscarding } = draft;
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (review.busy) return;
      if (menu) closeMenu();
      else if (selection.asking) selection.cancel();
      else if (discardShown) setDiscarding(false);
      else if (nowOpen) { setNowOpen(false); nowButton.current?.focus(); }
      else if (paletteOpen) { setPaletteOpen(false); paletteButton.current?.focus(); }
      else if (selection.on) selection.toggle();
      else close();
      return;
    }
    if (event.key === 'Tab' && !roles.editor) {
      const controls = 'button:not(:disabled):not([tabindex="-1"]), select:not(:disabled), input, [tabindex="0"]';
      const focusable = Array.from(dialog.current?.querySelectorAll<HTMLElement>(controls) ?? []).filter(item => item.getClientRects().length > 0);
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  };
  return { props, source, draft, switches, panels, popup, edits, drag, reorder, selection, tab, switchTab, keys, roles, review, memoryCount, setMemoryCount, setMemoryUnsaved };
}
type DialogState = ReturnType<typeof useDialogState>;
type DialogPart = { state: DialogState };

function seatControls(state: DialogState) {
  const { info, catalog, label } = state.source, { working, accepted, scope } = state.draft;
  // What the seat says under its model: why it cannot run right now or what was adjusted.
  const slotState = (slot: SlotId) => {
    const seat = getSlot(working, slot);
    if (!seat) return null;
    const judged = sameSeat(seat, getSlot(accepted, slot)) && !!getSlot(info.effective, slot), issues = judged ? issuesOf(info, slot) : [];
    if (issues.length) return { kind: 'warn', short: issueShort(issues[0]), title: joinSentences(issues.map(issueText)) };
    const row = modelRow(catalog, seat.model);
    if (row && row.available === false) {
      const reason = row.reason ?? '';
      return { kind: 'warn', short: t('不可用'), title: reason ? t('{model}（{reason}）', { model: label(seat.model), reason }) : label(seat.model) };
    }
    const family = row?.family ?? agentOfModel(seat.model);
    if (info.remoteRefusals?.[family]) {
      const issue: SeatIssue = { slot, code: 'cli-refused', family, reason: info.remoteRefusals[family] };
      return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
    }
    const cliState = info.cliStates?.[family];
    if (cliState === 'unknown' || cliState === 'missing' || cliState === 'outdated' || cliState === 'incomplete') {
      const issue: SeatIssue = { slot, code: `cli-${cliState}`, family };
      return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
    }
    if (!row?.available && info.installed && info.installed[family] === false) {
      const issue: SeatIssue = { slot, code: 'cli-missing', family };
      return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
    }
    if (info.catalogErrors?.[family] === 'auth_required') {
      const issue: SeatIssue = { slot, code: 'auth-required', family };
      return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
    }
    if (row && refusedEffort(seat, catalog)) {
      const issue: SeatIssue = { slot, code: 'effort-unsupported', family, model: seat.model, effort: seat.effort, efforts: row.efforts,
        ...(slot === info.lead && EFFORT.test(seat.effort) && { substitute: defaultEffortFor(seat.model, catalog) }) };
      return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
    }
    // Main tells this of what is saved: a model just picked, or one of the template beside a project, is told here.
    const untold = !judged && (scope === 'template' || getSlot(accepted, slot)?.model !== seat.model);
    if (untold && (!row || row.listed === false)) {
      const issue: SeatIssue = info.catalogPending?.[family] ? { slot, code: 'catalog-loading', family } : { slot, code: 'model-unlisted', family, model: seat.model };
      return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
    }
    return null;
  };
  const stateMark = (state: NonNullable<ReturnType<typeof slotState>>) => <span className={`seats-state is-${state.kind}`} title={state.title}>
    {state.kind === 'bad' ? <Prohibit size={14} aria-hidden="true" /> : <Warning size={14} aria-hidden="true" />}<span>{state.short}</span></span>;

  return { slotState, stateMark };
}

function SeatPicker({ state, role }: DialogPart & { role: TeamRole }) {
  const { info, catalog, label, seatName } = state.source, { working } = state.draft, { menu, openMenu } = state.popup;
  const { startDrag, dragged } = state.drag;
  const slot = role.id, seat = getSlot(working, slot), model = seat?.model;
  const name = model ? label(model) : t('未设置');
  const summary = seat ? [effortWord(seat.effort, t), fastWord(runningFast(info, seat), t), seat.ultracode && 'Ultracode'].filter(Boolean).join(' · ') : '';
  return <button type="button" className="seats-gem" data-pick={slot} data-ultracode-on={seat?.ultracode || undefined} aria-haspopup="menu"
    aria-expanded={menu?.slot === slot && menu.kind === 'model'} title={[name, summary].filter(Boolean).join(' · ')}
    aria-label={t('{seat}：选择模型（{model}）', { seat: seatName(slot), model: [name, summary].filter(Boolean).join(' · ') })}
    onPointerDown={event => { if (model) startDrag(event, model, slot); }}
    onClick={event => { if (!dragged.current || event.detail === 0) openMenu(slot, event.currentTarget); }}>
    {model && <i className="seats-mk" data-family={rowFor(catalog, model)?.family ?? agentOfModel(model)} aria-hidden="true" />}
    <span className="seats-gem-words"><span className="seats-gem-name">{name}</span>{summary && <span className="seats-gem-summary">{summary}</span>}</span>
    <CaretDown size={14} aria-hidden="true" />
  </button>;
}

function RoleActions({ state, role, library }: DialogPart & { role: TeamRole; library?: boolean }) {
  const { team } = state.draft, { edit, spawn, change, remove, move } = state.roles;
  const place = library ? -1 : team.indexOf(role.id);
  const lock = role.locked.includes('enabled');
  const custom = role.source === 'custom', canSpawn = role.kind !== 'lead' && !role.locked.includes('copy') && !role.deprecated;
  const toggleReason = lock ? t('总指挥必须保留。') : undefined;
  const run = (action: () => void) => { if (!library) state.popup.closeMenu(); action(); };
  const membership = (action: () => void) => run(() => {
    const panel = state.panels.dialog.current;
    (panel?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? panel)?.focus({ preventScroll: true });
    action();
  });
  const cls = library ? 'seats-btn' : 'seats-menu-item', itemRole = library ? undefined : 'menuitem';
  const reasonId = `seats-${role.id}-${library ? 'library' : 'menu'}-lock`;
  return <div className={library ? 'seats-role-actions' : 'seats-menu-list'}>
    <button type="button" className={cls} role={itemRole} data-edit-role={role.id} onClick={() => run(() => edit(role))}>{t('角色设置')}</button>
    <button type="button" className={cls} role={itemRole} data-toggle-role={role.id} disabled={!!library && !!toggleReason}
      aria-disabled={!!toggleReason || undefined} aria-describedby={toggleReason ? reasonId : undefined}
      title={library ? toggleReason : undefined}
      onClick={() => { if (!toggleReason) membership(() => change(role, { enabled: !role.enabled })); }}>
      {t(role.enabled ? library ? '移出团队' : '停用' : '加入团队')}
    </button>
    {toggleReason && <span id={reasonId} className={library ? 'seats-sr-only' : 'seats-role-reason'} data-role-lock="membership">{toggleReason}</span>}
    {canSpawn && <button type="button" className={cls} role={itemRole} data-spawn-same-role={role.id}
      onClick={() => run(() => spawn(role))}>{t('派遣同角色')}</button>}
    {custom && <button type="button" className={cls} role={itemRole} disabled={!!library && lock}
      aria-disabled={lock || undefined} aria-describedby={lock ? reasonId : undefined}
      onClick={() => { if (!lock) membership(() => remove(role)); }}>{t('删除角色')}</button>}
    {place >= 0 && <>
      <button type="button" className={cls} role={itemRole} data-move-role="-1" disabled={place === 0}
        onClick={() => run(() => move(role, -1))}>{t('前移')}</button>
      <button type="button" className={cls} role={itemRole} data-move-role="1" disabled={place === team.length - 1}
        onClick={() => run(() => move(role, 1))}>{t('后移')}</button>
    </>}
  </div>;
}

function RoleLibrary({ state }: DialogPart) {
  const { roles, enabled } = state.draft;
  // The library's own search and filter: a key typed draws the library, not the dialog.
  const [query, setQuery] = useState(''), [filter, setFilter] = useState('');
  const [picks, setPicks] = useState<LibraryPicks>({ counts: {}, anchor: null });
  const customCount = roles.filter(role => role.source === 'custom').length;
  const search = query.trim().toLocaleLowerCase();
  // Every role Agentrix ships is built in, the library's included; only the owner's own roles are not.
  const matches = (role: TeamRole) => !filter || filter === 'enabled' && role.enabled
    || (filter === 'builtin' ? role.source !== 'custom' : role.source === filter);
  const visible = roles.filter(role => matches(role)
    && [roleName(role), role.id, role.duty, role.detail, roleDefinition(role).description].some(value => value.toLocaleLowerCase().includes(search)));
  // Escape lets go of the ticks before it closes the dialog.
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || !Object.keys(picks.counts).length) return;
    event.stopPropagation();
    setPicks({ counts: {}, anchor: null });
  };
  return <section className="seats-library" id="seats-library-panel" role="tabpanel" aria-labelledby="seats-library-tab" onKeyDown={keys}>
    <div className="seats-library-tools" data-kept={roles.some(role => Object.hasOwn(picks.counts, role.id)) || undefined}>
      <div className="seats-library-filters" role="group" aria-label={t('筛选角色')}>
        {Object.entries({ '': '所有角色', builtin: '内置角色', library: '专业方向', custom: '自定义', enabled: '已启用' }).map(([id, title]) =>
          <button key={id} type="button" className="seats-btn" aria-pressed={filter === id} onClick={() => setFilter(id)}>{t(title)}</button>)}
      </div>
      <label className="seats-search"><input type="search" aria-label={t('搜索角色')} placeholder={t('搜索角色')}
        value={query} onChange={event => setQuery(event.target.value)} /></label>
      <span className="seats-grow" />
      <LibraryAdd roles={roles} picks={picks} setPicks={setPicks} room={state.roles.room} add={state.roles.addMany}>
        {t('自定义 {custom} · 已启用 {enabled}', { custom: customCount, enabled: enabled.length })}</LibraryAdd>
      <button type="button" className="seats-btn" data-new-role onClick={() => state.roles.create()}>{t('新建角色')}</button>
    </div>
    <div className="seats-library-grid">{visible.map(role => {
      const duty = role.source === 'custom' ? role.duty : t(role.detail || role.duty);
      return <article className="seats-library-card" data-library-role={role.id} data-enabled={role.enabled} key={role.id}>
        <div className="seats-team-name"><LibraryTick role={role} visible={visible} picks={picks} setPicks={setPicks} />
          <RoleIcon id={role.id} /><h3 title={roleName(role)}>{roleName(role)}</h3>
          {currentLanguage() === 'zh' && ROLE_NAMES[role.id] && <span className="seats-role-english" lang="en">{ROLE_NAMES[role.id]}</span>}
          {role.source === 'custom' && <span className="seats-tag">{t('项目角色')}</span>}
          <RetiredTag state={state} role={role} />
          {role.enabled && <span className="seats-tag seats-library-joined">✓ {t('已加入')}</span>}
        </div>
        <div className="seats-library-duty"><p title={duty} role="group" tabIndex={0} aria-label={duty} data-role-detail>{duty}</p>
          <LibraryCount role={role} picks={picks} setPicks={setPicks} /></div>
        <RoleActions state={state} role={role} library />
      </article>;
    })}</div>
    {!visible.length && <p>{t('没有匹配的角色')}</p>}
  </section>;
}

// A role Agentrix no longer ships stays for the project that still uses it: it says so, names the role that took its work over, and on a team card
// stops it in one click (a draft change, saved like any other).
function RetiredTag({ state, role, stop }: DialogPart & { role: TeamRole; stop?: boolean }) {
  if (!role.deprecated) return null;
  const heir = state.draft.roles.find(item => item.id === role.deprecated!.replacement), words = t('已下线，建议改用「{role}」', { role: heir ? roleName(heir) : role.deprecated.replacement });
  return <>
    <span className="seats-tag is-retired" title={words} data-role-retired={role.id}>{t('已下线')}<span className="seats-sr-only">{words}</span></span>
    {stop && role.enabled && <button type="button" className="seats-btn is-small" data-retire-role={role.id} title={words}
      onClick={() => state.roles.change(role, { enabled: false })}>{t('停用')}</button>}
  </>;
}

function TeamCard({ state, role, lead, changed }: DialogPart & { role: TeamRole; lead?: boolean; changed: boolean }) {
  const { over } = state.drag;
  const { menu, openMenu } = state.popup;
  const { slotState, stateMark } = seatControls(state);
  const id = role.id, mark = slotState(id), custom = role.source === 'custom';
  const duty = custom ? role.duty : t(role.detail || role.duty);
  // The small line under the name: the English name beside a Chinese one, then what the role may change.
  const english = currentLanguage() === 'zh' ? ROLE_NAMES[id] : undefined, access = accessSummary(roleDefinition(role));
  const meta = [english, access].filter(Boolean).join(' · ');
  // A specialty is a library writer main derives from Developer; Developer itself sits in the library too.
  const specialties = id === 'developer'
    ? state.draft.roles.filter(item => item.source === 'library' && item.inherits === 'developer' && item.kind === 'author').map(roleName) : [];
  const specialtyCount = specialties.length === 1 ? t('专长 1') : t('专长 {count}', { count: specialties.length });
  const specialtyNames = specialties.join(roleSeparator());
  const classes = ['seats-team-card', lead && 'is-lead', over === id && 'is-over', state.reorder.drag?.id === id && 'drag-source'].filter(Boolean).join(' ');
  const moreTitle = t('{seat}：角色操作', { seat: roleName(role) });
  return <article className={classes} data-seat={id} data-slot={id} aria-label={roleName(role)} inert={!lead && state.selection.on || undefined}>
    <div className="seats-team-info">
      <div className="seats-team-head"><RoleIcon id={id} />
        <div className="seats-team-title">
          <div className="seats-team-name">
            <h3 title={roleName(role)}>{roleName(role)}</h3>
            {specialties.length > 0 && <span className="seats-tag" title={specialtyNames} role="group" tabIndex={0}
              aria-label={`${specialtyCount} · ${specialtyNames}`} data-role-detail>{specialtyCount}</span>}
            {custom && <span className="seats-tag">{t('项目角色')}</span>}
            <RetiredTag state={state} role={role} stop />
            {lead && <span className="seats-tag seats-lead-lock" title={t('总指挥必须保留。')}><LockSimple size={14} aria-hidden="true" /></span>}
            {changed && <span className="seats-chg" title={t('已改')}>●<span className="seats-sr-only">{t('已改')}</span></span>}
          </div>
          <p className="seats-team-meta" title={meta} role="group" tabIndex={0} aria-label={meta} data-role-detail>
            {english && <><span lang="en">{english}</span> · </>}{access}</p>
        </div>
      </div>
      <div className="seats-team-words">
        <p className="seats-team-duty" title={duty} role="group" tabIndex={0} aria-label={duty} data-role-detail>{duty}</p>
        {mark && stateMark(mark)}
      </div>
    </div>
    {lead && <button type="button" className={`seats-btn seats-conductor${state.draft.config.conductor ? ' is-on' : ''}`} data-conductor
      aria-pressed={!!state.draft.config.conductor}
      onClick={() => state.draft.setConfig({ ...state.draft.config, conductor: !state.draft.config.conductor })}>
      <i className="seats-conductor-knob" aria-hidden="true" />{t(state.draft.config.conductor ? '指挥家模式：开' : '指挥家模式：关')}</button>}
    <SeatPicker state={state} role={role} />
    <button type="button" className="seats-btn is-icon seats-role-more" data-role-more={id}
      aria-haspopup="menu" aria-expanded={menu?.slot === id && menu.kind === 'role'} title={moreTitle} aria-label={moreTitle}
      onClick={event => openMenu(id, event.currentTarget, 'role')}><DotsThree size={20} weight="bold" aria-hidden="true" /></button>
  </article>;
}

function TeamChart({ state }: DialogPart) {
  // The button is gone once the library shows: its tab takes the focus first.
  const openLibrary = () => {
    state.panels.dialog.current?.querySelector<HTMLElement>('[data-routing-tab="library"]')?.focus({ preventScroll: true });
    state.switchTab('library');
  };
  const { info } = state.source, { enabled, working, baseline } = state.draft, { drag, order, onPointerDown, onClickCapture } = state.reorder;
  const lead = enabled.find(role => role.id === info.lead), team = enabled.filter(role => role.id !== info.lead);
  const shown = order ? order.flatMap(id => team.find(role => role.id === id) ?? []) : team;
  const changed = changedSeats(enabled.map(role => role.id), working, baseline);
  const conductor = !!state.draft.config.conductor, unavailable = conductor ? '' : ' is-unavailable', empty = team.length === 0;
  const modeNote = empty ? '指挥家模式已关闭：总指挥自己完成所有任务。' : '指挥家模式已关闭：总指挥自己完成所有任务，其余角色不可用。';
  // A lifted card leaves its slot: the slot keeps the height it had, or a row whose tallest card is lifted would shrink under the pointer.
  const pickUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const slot = (event.target as Element).closest<HTMLElement>('[data-role-slot]');
    slot?.style.setProperty('--slot-height', `${slot.offsetHeight}px`);
    onPointerDown(event);
  };
  // Three levels joined by straight centred lines: the owner, the lead's card, then the team's cards under their caption, so no line crosses rows.
  return <div className="seats-chart" id="seats-team-panel" role="tabpanel" aria-labelledby="seats-team-tab">
    <div className="seats-owner" data-owner>
      <span className="seats-role-icon"><User size={18} aria-hidden="true" /></span>
      <h3>{t('主人')}</h3>{currentLanguage() === 'zh' && <span className="seats-role-english" lang="en">Owner</span>}
      <span className="seats-owner-divider" aria-hidden="true" /><p>{t('目标、预算、重大决策、最终授权')}</p>
    </div>
    {lead && <><div className="seats-chart-link" aria-hidden="true" />
      <TeamCard state={state} role={lead} lead changed={changed.includes(lead.id)} /></>}
    <div className="seats-chart-link" aria-hidden="true" />
    <section className="seats-team-group" data-team-group aria-labelledby="seats-team-group-title">
      <h4 id="seats-team-group-title">{t('团队成员')}</h4>
      {conductor && !empty && <TeamSelectBar selection={state.selection} />}
      {!conductor && <p className="seats-mode-note" role="status">{t(modeNote)}</p>}
      {empty ? <p className="seats-team-empty" data-team-empty>{t('团队里还没有成员。点「添加角色」从角色库挑选。')}</p>
        : <div className={`seats-team-grid${unavailable}${drag ? ' is-reordering' : ''}`}
          aria-disabled={!conductor || undefined} onPointerDown={pickUp} onClickCapture={onClickCapture}>
          {shown.map(role => <div key={role.id} className={`seats-team-slot${drag?.id === role.id ? ' drag-placeholder' : ''}`} data-role-slot={role.id}>
            <TeamCard state={state} role={role} changed={changed.includes(role.id)} />
            {state.selection.on && <TeamPick role={role} selection={state.selection} />}</div>)}
        </div>}
    </section>
    <button type="button" className="seats-btn seats-add-role" data-add-role onClick={openLibrary}>
      <Plus size={16} aria-hidden="true" />{t('添加角色')}<span>{enabled.length}</span>
    </button>
  </div>;
}

// The notes of a provider's list with the refresh beside them; in a role's model menu the button is one of its items.
function ListNote({ state, family, menu }: DialogPart & { family: AgentProvider; menu?: boolean }) {
  const { refreshing, refresh } = state.source, notes = listNotes(state.source, family), busy = refreshing === 'manual';
  if (!notes.length) return null;
  return <div className="seats-none" data-list-note={family}>
    <div role="status">{notes.map(note => <p key={note}>{note}</p>)}</div>
    <button type="button" className={menu ? 'seats-menu-item' : 'seats-btn is-small'} role={menu ? 'menuitem' : undefined} data-refresh-list={family}
      aria-disabled={busy || undefined} aria-busy={busy} onClick={() => { if (!busy) void refresh(); }}>
      <ArrowsClockwise size={14} aria-hidden="true" />{t('刷新模型列表')}</button>
  </div>;
}

function ModelPalette({ state }: DialogPart) {
  const { catalog } = state.source, { paletteBox, paletteButton, paletteOpen, setPaletteOpen } = state.panels;
  const { startDrag, ghost } = state.drag;
  const { folds, setFolds } = state.panels;
  // The search is the tray's own: a key typed draws the tray, not the dialog.
  const [query, setQuery] = useState('');
  const searching = query.trim() !== '', groups = paletteGroups(catalog, query);
  const chip = (row: SeatModel, old = false) => {
    const off = !row.available, name = modelLabel(catalog, row.model, true);
    const hint = off ? t('{model}（{reason}）不能放入座位', { model: name, reason: row.reason ?? '' }) : t('{model} · 拖到座位上', { model: name });
    return <span key={row.model} className={`seats-chip${old ? ' is-old' : ''}${off ? ' is-off' : ''}`}
      data-chip={row.model} data-family={row.family} aria-disabled={off || undefined} title={hint}
      onPointerDown={event => startDrag(event, row.model, null)}>
      <i className="seats-mk" data-family={row.family} /><span className="seats-chip-name">{name}</span>
      {row.listed === false && <small data-unlisted>{t('不在最新列表')}</small>}
    </span>;
  };
  const close = () => { setPaletteOpen(false); paletteButton.current?.focus(); };
  const classes = ['seats-palette', paletteOpen && 'is-open', ghost && 'is-dragging'];
  return <aside id="seats-model-tray" ref={paletteBox} className={classes.filter(Boolean).join(' ')} aria-label={t('模型盘')}>
    <header className="seats-palette-head">
      <h3>{t('模型盘')}</h3><span>{t('拖到角色上')}</span><span className="seats-grow" />
      <button type="button" className="seats-btn is-icon seats-palette-close" aria-label={t('关闭')} onClick={close}><X size={16} aria-hidden="true" /></button>
    </header>
    <label className="seats-search"><MagnifyingGlass size={16} aria-hidden="true" />
      <input type="search" data-palette-search spellCheck={false} aria-label={t('搜索模型')} placeholder={t('搜索模型')}
        value={query} onChange={event => setQuery(event.target.value)} />
    </label>
    {adapters().map(({ manifest: { id } }) => <ListNote key={id} state={state} family={id} />)}
    <div className="seats-groups">{groups.map(group => {
      const key = group.family, older = group.lines.flatMap(line => line.older);
      const open = searching || !!folds[key];
      return <section key={key} className="seats-group" data-group={key}>
        <h4><ProviderMark family={key} />{group.shortLabel} · {group.total}</h4>
        {group.lines.filter(line => line.shown.length > 0).map(line =>
          <div key={line.name} className="seats-line" data-line={line.name || 'other'}>{line.shown.map(row => chip(row))}</div>)}
        {older.length > 0 && <div className="seats-line">
          {open && older.map(row => chip(row, true))}
          {!searching && <button type="button" className="seats-fold" data-fold={key} aria-expanded={open}
            onClick={() => setFolds(previous => ({ ...previous, [key]: !open }))}>
            {open ? t('收起更早版本') : t('更早版本 ({count})', { count: older.length })}
          </button>}
        </div>}
      </section>;
    })}{!groups.length && <p className="seats-none">{t('没有匹配的模型')}</p>}</div>
  </aside>;
}

const SCOPE_WORDS: Record<Scope, string> = { project: '本项目', template: '我的默认模板' };

// Says what is saved and where the unsaved changes are; what the running sessions did with a save is the strip's (PaneSwitches).
function RoutingStatus({ state }: DialogPart) {
  const { info } = state.source, { scope, dirty, count, saving, slow } = state.draft;
  const reviewStatus = state.review.visible && (info.routing.state === 'pending' ? '等你确认' : info.routing.state === 'invalid' ? '文件未应用' : null);
  const settled = !saving && !reviewStatus && !dirty;
  return <span className={`seats-effective${settled ? ' is-saved' : ''}`} data-routing-status role="status">
    {saving ? t(slow ? '保存还没有结果' : '正在保存…') : reviewStatus ? t(reviewStatus) : dirty ? <>
      <span aria-hidden="true">●</span>{t(SCOPE_WORDS[scope])} · {count === 1 ? t('1 处改动未保存') : t('{count} 处改动未保存', { count })}
    </> : <>
      <span aria-hidden="true">✓</span>{t('已保存')}
      {scope === 'template' && <span className="seats-template-note">· {t('新项目默认沿用此模板')}</span>}
    </>}
  </span>;
}

// The running sessions after a save: still stopping and switching, or left on the old settings, with 重试切换 where main takes one.
function PaneSwitches({ state }: DialogPart) {
  const { moving, failed, retryable, retrying, retry } = state.switches;
  return <>
    {moving > 0 && <div className="seats-banner" role="status" data-switching><ArrowsClockwise size={16} aria-hidden="true" />
      <span>{t('{count} 个会话正在停止并切换到新配置', { count: moving })}</span></div>}
    {failed > 0 && <div className="seats-banner is-bad" role="alert" data-switch-failed><Warning size={16} aria-hidden="true" />
      <span>{t('{count} 个会话没切换成功，仍在用原配置', { count: failed })}</span>
      {retryable && <button type="button" className="seats-btn" data-retry-switch disabled={retrying} aria-busy={retrying}
        onClick={() => { void retry(); }}>{t('重试切换')}</button>}</div>}
  </>;
}

function DialogHeader({ state }: DialogPart) {
  const { whole: info } = state.source, { close } = state.panels;
  const { scope, changeScope, saving, dirty, canReset, createFile, mayOverwrite, refusal, teamError, stale, save, unsaved } = state.draft;
  const { projectId } = state.props;
  const { routing } = info;
  const switchScope = (scope: Scope) => { state.switchTab('team'); changeScope(scope); };
  const { busy } = state.review;
  const saveLabel = createFile ? '为本项目创建配置' : scope === 'template' ? '保存模板' : '保存路由';
  const createHint = t('创建 .agentrix/routing.json。');
  // Each scope keeps its own draft: a scope with changes not saved says so on its own button, the one shown or not.
  const unsavedNote = (key: Scope) => unsaved[key] > 0 && <span className="seats-scope-note" data-scope-unsaved={key}>{t('未保存')}</span>;
  return <header className="seats-head">
    <h2 id="seats-title">{t('模型路由')}</h2>
    <div className="seats-sources" role="group" aria-label={t('设置范围')}>
      {projectId && <button type="button" className="seats-btn" data-scope="project" aria-pressed={scope === 'project'}
        data-routing-source={scope === 'project' ? routing.layer : undefined}
        title={routing.remote ? undefined : `${routingLayer(routing)} · .agentrix/routing.json`} disabled={busy} onClick={() => switchScope('project')}>
        {t('本项目')}{routing.remote ? <span className="seats-scope-note">{t('SSH（本机设置）')}</span> : <>{' '}<span className="seats-scope-path">.agentrix/routing.json</span></>}{unsavedNote('project')}
      </button>}
      <button type="button" className="seats-btn" data-scope="template" aria-pressed={scope === 'template'}
        title={t('新项目默认沿用此模板')} disabled={busy} onClick={() => switchScope('template')}>{t('我的默认模板')}{unsavedNote('template')}</button>
    </div>
    <div className="seats-head-actions">
      <RoutingStatus state={state} />
      <button type="button" className="seats-btn" data-reset title={t('恢复默认')} disabled={busy || !canReset || state.review.visible}
        onClick={() => { state.popup.setMenu(null); state.draft.reset(); }}>
        <ArrowCounterClockwise size={16} aria-hidden="true" /><span className="seats-reset-word">{t('恢复默认')}</span>
      </button>
      <button type="button" className={`seats-btn${(dirty || saving) && !state.review.visible ? ' is-primary' : ''}`} data-save aria-busy={saving}
        disabled={(!dirty && !createFile) || stale || !!refusal || !!teamError || saving || busy || !mayOverwrite || state.review.visible}
        title={createFile ? createHint : undefined} aria-describedby={createFile ? 'seats-create-hint' : undefined} onClick={() => { void save(); }}>{t(saveLabel)}</button>
      {createFile && <span id="seats-create-hint" className="seats-sr-only">{createHint}</span>}
    </div>
    <button type="button" className="seats-btn is-icon" aria-label={t('关闭')} disabled={busy} onClick={close}><X size={16} aria-hidden="true" /></button>
  </header>;
}

function DialogToolbar({ state }: DialogPart) {
  const { info, catalog, refresh, refreshing } = state.source;
  const { nowButton, nowOpen, setNowOpen, paletteButton, paletteOpen, setPaletteOpen } = state.panels;
  const { tab, switchTab } = state;
  const catalogs = adapters().flatMap(({ manifest: { id, shortLabel, models: { fallback } } }) =>
    fallback || catalog.some(row => row.family === id && row.available && row.listed !== false) ? [{ shortLabel, at: info.catalogAt?.[id] ?? null }] : []);
  const latest = Math.max(...catalogs.map(({ at }) => at ?? 0)) || null;
  const counts = { team: state.draft.enabled.length, library: state.draft.roles.length, memory: state.memoryCount };
  // Team memory belongs to a project: the template alone has none.
  const tabs: Tab[] = state.props.projectId ? ['team', 'library', 'memory'] : ['team', 'library'];
  return <div className="seats-toolbar">
    {!state.review.visible && <RoutingTabs tab={tab} tabs={tabs} choose={switchTab} counts={counts} />}
    <span className="seats-grow" />
    {/* This conversation's seats and the model list are routing's: team memory has neither. */}
    {tab !== 'memory' && <>
      <button type="button" ref={nowButton} className="seats-btn" data-now aria-expanded={nowOpen}
        onClick={() => setNowOpen(!nowOpen)}>{t('本次对话')}<CaretDown size={16} aria-hidden="true" /></button>
      <span className="seats-age" data-catalog-at title={catalogs.map(({ shortLabel, at }) => `${shortLabel} ${ageText(at)}`).join(' · ')}>
        {t('模型列表 {age}', { age: ageText(latest) })}
      </span>
      <button type="button" className="seats-btn is-icon" data-refresh disabled={refreshing === 'manual'} aria-busy={refreshing === 'manual'}
        title={t('刷新模型列表')} aria-label={t('刷新模型列表')} onClick={() => { void refresh(); }}>
        <ArrowsClockwise size={16} className={refreshing === 'manual' ? 'loading-spinner' : undefined} aria-hidden="true" />
      </button>
    </>}
    {!state.review.visible && tab === 'team' && <button type="button" ref={paletteButton} className="seats-btn"
      data-palette-toggle aria-expanded={paletteOpen}
      aria-controls="seats-model-tray" onClick={() => setPaletteOpen(!paletteOpen)}>
      <SidebarSimple size={16} aria-hidden="true" />{t('模型盘')}
    </button>}
    {nowOpen && <ConversationChoices state={state} />}
  </div>;
}

function ConversationChoices({ state }: DialogPart) {
  const { whole: info } = state.source, label = (model: string) => modelLabel(info.catalog, model);
  const { nowBox, setNowOpen, nowButton } = state.panels;
  const { terminalId } = state.props;
  const seatTags = info.current && info.roles.filter(role => role.enabled !== false).map(role => {
    const seat = displayedSeat(info, role.id);
    return <span key={role.id} className="seats-now" data-current-seat={role.id}>
      <b>{roleName(role)}</b>{seat ? seatSettingText(seat, label(seat.model), t) : '—'}
    </span>;
  });
  return <div ref={nowBox} className="seats-nowbox" role="region" aria-label={t('本次对话（只读）')}>
    <div className="seats-menu-head"><b>{t('本次对话（只读）')}</b>
      <button type="button" className="seats-btn is-icon" aria-label={t('关闭')} onClick={() => { setNowOpen(false); nowButton.current?.focus(); }}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
    {seatTags && <div className="seats-nows">{seatTags}</div>}
    {!seatTags && <span>{terminalId ? t('这个终端还没有运行中的对话') : t('没有选定终端')}</span>}
  </div>;
}

function DialogStrip({ state }: DialogPart) {
  const { moved, label, seatName, info } = state.source;
  const { count, scope, saving, slow, refusal, discardShown, setDiscarding, teamError, stale, reload, leave, hasDrafts, batch, config } = state.draft;
  const notice = stale && state.source.notice?.kind !== 'error' ? { kind: 'error', text: changedText(info, scope) } : state.source.notice;
  const { keepButton } = state.panels;
  const english = currentLanguage() === 'en';
  const refused = refusal && `${refusal.seat ? seatName(refusal.seat) + roleColon() : ''}${routingError(refusal)}`;
  const movedText = moved.map(({ seat, from, to }) =>
    `${seatName(seat)}${roleColon()}${label(from)} → ${label(to)}`).join(english ? '; ' : '；');
  return (
    <section className="seats-strip" aria-label={t('模型路由')}>
      {scope === 'project' && info.routing.notice === 'file-deleted' && <p role="status">{t('路由文件已删除。')}</p>}
      {scope === 'project' && info.routing.state === 'rejected' && <div className="seats-banner">
        <span>{t('已保留当前配置')}{info.routing.error && <> · {routingError(info.routing.error)}</>}</span>
        {(info.routing.actions.length > 0 || info.routing.raw !== undefined) &&
          <button type="button" className="seats-btn" onClick={state.review.open}>{t('查看文件')}</button>}
      </div>}
      {stale && <button type="button" className="seats-btn" data-reload-routing disabled={saving}
        onClick={() => { void reload(); }}>{t('重新载入配置')}</button>}
      {teamError && <div className="seats-banner is-bad" role="alert">{routingError(teamError)}</div>}
      <PaneSwitches state={state} />
      {moved.length > 0 && <div className="seats-banner" role="status" data-moved><CheckCircle size={16} aria-hidden="true" />
        <span>{t('默认已更新为 {changes}', { changes: movedText })}</span></div>}
      {refused && <div className="seats-banner is-bad" role="alert"><Prohibit size={16} aria-hidden="true" /><span>{refused}</span></div>}
      {discardShown && <div className="seats-banner is-warn" role="alertdialog" aria-label={t(slow ? '保存还没有结果' : '放弃未保存的修改？')}><Warning size={16} aria-hidden="true" />
        <span>{(!slow || hasDrafts) && (count ? t('有 {count} 个座位的修改还没保存，关闭会丢掉它们。', { count }) : t('关闭会丢掉未保存的修改。'))}
          {slow && t('这次改动可能还没存上，结果出来后会另行提示。')}</span>
        <button ref={keepButton} type="button" className="seats-btn" data-keep onClick={() => setDiscarding(false)}>{t(slow ? '继续等' : '继续编辑')}</button>
        <button type="button" className="seats-btn" data-discard onClick={leave}>{t(slow ? '直接关闭' : '放弃修改')}</button></div>}
      {batch && <BatchNotice batch={batch} losses={undoLosses(config, batch)} undo={state.roles.undo} />}
      <p className="seats-notice" role="status" aria-live="polite" data-kind={notice?.kind}>
        {notice?.kind === 'ok' && <CheckCircle size={16} aria-hidden="true" />}{notice?.text}</p>
    </section>
  );
}

function PickerSettings({ state, role }: DialogPart & { role: TeamRole }) {
  const { info, catalog, seatName } = state.source, { working } = state.draft;
  const { edit } = state.edits;
  const slot = role.id, seat = getSlot(working, slot);
  const unread = unreadSpeed(seat?.fast), [openedUnread] = useState(unread);
  if (!seat) return null;
  const model = rowFor(catalog, seat.model);
  const { manifest } = adapterOfModel(seat.model), running = runningFast(info, seat);
  const shownEfforts = allowedEffortsFor(seat.model, catalog);
  const unsupportedEffort = refusedEffort(seat, catalog);
  const showFast = support(manifest, 'fast').ok;
  const showUltracode = allowsUltracode(seat.model, role.kind === 'lead');
  const ultracodeNote = showUltracode ? t('每个任务都用多代理工作流，消耗更多') : null;
  const notes = model?.fast ? manifest.models.fastNotes : undefined;
  const fastNote = showFast ? !model?.fast ? t(FAST_REASONS[model?.fastReason ?? 'unsupported']) : notes && t(notes.billing) : undefined;
  const chooseFast = (next: FastMode) => edit(setFast(working, slot, next, catalog), slot);
  const tiers = fastTiers(model), fastLabel = t('{seat}快速模式', { seat: seatName(slot) });
  // A saved speed that is none is neither on nor off: the model's speeds are listed, none pressed. They stay until the menu closes, so the pressed one keeps the focus.
  const listSpeeds = unread || openedUnread || showFast && tiers.length > 2;
  return <div className="seats-menu-list seats-menu-settings">
    <div className="seats-picker-efforts" data-effort={slot} data-tile-effort={slot} role="group" aria-label={t('{seat}的推理强度', { seat: seatName(slot) })}>
      <span>{t('强度')}</span>
      {shownEfforts.map(effort => <button key={effort} type="button" className="seats-btn is-small"
        data-pop-effort={effort} aria-pressed={effort === seat.effort}
        onClick={() => edit(setEffort(working, slot, effort, catalog), slot)}>{effortWord(effort, t)}</button>)}
    </div>
    {unsupportedEffort && <small className="seats-menu-note" data-effort-note role="status">
      {t('当前强度「{effort}」不被此模型支持，请改选上方强度或更换模型。', { effort: effortWord(seat.effort, t) })}
    </small>}
    {listSpeeds && <FastTiers slot={slot} tiers={tiers} value={running} label={fastLabel} note={fastNote} choose={chooseFast} />}
    {showFast && !listSpeeds && <button type="button" className="seats-switch" role="switch" aria-checked={isFast(running)} data-fast={slot} data-tile-fast={slot}
      disabled={!model?.fast && !isFast(running)} aria-label={fastLabel} title={fastNote}
      onClick={() => chooseFast(!isFast(running))}>{t('快速')}<i /></button>}
    {showUltracode && <button type="button" className="seats-switch" role="switch" aria-checked={!!seat.ultracode} data-ultracode={slot}
      aria-describedby="seats-ultracode-note"
      onClick={() => edit({ ok: true, map: withSlot(working, slot, { ...seat, ultracode: !seat.ultracode }) }, slot)}>Ultracode<i /></button>}
    {fastNote && fastNote !== ultracodeNote && <small className="seats-menu-note" data-fast-note>{fastNote}</small>}
    {ultracodeNote && <small className="seats-menu-note" id="seats-ultracode-note">{ultracodeNote}</small>}
  </div>;
}

// Off, fast and ultrafast for a model whose row offers ultrafast: one pressed choice, in the effort row's own buttons.
function FastTiers({ slot, tiers, value, label, note, choose }: {
  slot: SlotId; tiers: FastMode[]; value: FastMode; label: string; note?: string; choose: (fast: FastMode) => void;
}) {
  return <div className="seats-picker-efforts" data-fast-tiers={slot} data-tile-fast={slot} role="group" aria-label={label} title={note}>
    <span>{t('速度')}</span>
    {tiers.map(tier => <button key={String(tier)} type="button" className="seats-btn is-small" data-pop-fast={String(tier)}
      aria-pressed={tier === value} onClick={() => choose(tier)}>{fastWord(tier, t, t('关'))}</button>)}
  </div>;
}

function TeamModelOptions({ state, selected, pick, lead }: DialogPart & {
  selected?: string; pick: (model: string) => void; lead: boolean;
}) {
  const { catalog, info, remoteRefusals } = state.source, { modelFolds, setModelFolds } = state.popup;
  const offered = adapters().filter(({ manifest }) => !lead || canLead(manifest)).map(({ manifest }) => manifest.id);
  // A CLI the server cannot run (its check said why) offers no models there; one whose list merely could not be read keeps those known before.
  const groups = paletteGroups(catalog).filter(({ family, lines }) => lines.length > 0 && offered.includes(family)
    && (!remoteRefusals[family] || listReadFailed(info, family)));
  // A CLI with no model to offer keeps its group, saying why (not signed in, not installed).
  const unread = offered.filter(family => !groups.some(group => group.family === family) && listNotes(state.source, family).length > 0)
    .map(family => <div key={family} className="seats-picker-family" role="group" aria-label={agentShortLabel(family)} data-picker-unread={family}>
      <span aria-hidden="true">{roleBrandIcons[family] && <ProviderMark family={family} />}{agentShortLabel(family)}</span>
      <ListNote state={state} family={family} menu />
    </div>);
  return [...groups.map(({ family, shortLabel, lines }) => {
    const current = lines.flatMap(line => [...line.shown, ...line.older.filter(row => row.model === selected)]);
    const older = lines.flatMap(line => line.older.filter(row => row.model !== selected));
    const open = !!modelFolds[family];
    return <div key={family} className="seats-picker-family" role="group" aria-label={shortLabel}>
      <span aria-hidden="true">{roleBrandIcons[family] && <ProviderMark family={family} />}{shortLabel}</span>
      <ListNote state={state} family={family} menu />
      {modelMenuItems(current, selected, pick)}
      {older.length > 0 && <>
        <button type="button" className="seats-menu-item seats-menu-fold" role="menuitem" data-picker-fold={family} aria-expanded={open}
          onClick={() => setModelFolds(previous => ({ ...previous, [family]: !open }))}>
          {open ? t('收起更早版本') : t('更早版本 ({count})', { count: older.length })}
        </button>
        {open && modelMenuItems(older, selected, pick)}
      </>}
    </div>;
  }), ...unread];
}

function DialogMenu({ state }: DialogPart) {
  const { menu, menuBox, custom, setCustom, closeMenu, menuKeys } = state.popup;
  const { seatName } = state.source;
  const { assign, submitCustom } = state.edits;
  if (!menu) return null;
  const pick = (slot: SlotId, model: string) => { assign(slot, model); closeMenu(); };
  const role = state.draft.enabled.find(item => item.id === menu.slot);
  const selected = getSlot(state.draft.working, menu.slot)?.model;
  const menuStyle = { left: menu.left, top: menu.top, bottom: menu.bottom, width: menu.width, maxHeight: menu.maxHeight, '--menu-room': `${menu.maxHeight}px` } as CSSProperties;
  return <>
  {menu.kind === 'role' && role && <div ref={menuBox} className="seats-menu is-role" role="menu"
    aria-label={t('{seat}：角色操作', { seat: seatName(menu.slot) })} style={menuStyle} onKeyDown={menuKeys}>
    <MenuHeader title={seatName(menu.slot)} close={closeMenu} />
    <RoleActions state={state} role={role} />
  </div>}
  {menu.kind === 'model' && <div key={menu.slot} ref={menuBox} className="seats-menu" data-model-picker-menu style={menuStyle}>
    <MenuHeader title={t('{seat}：选择模型', { seat: seatName(menu.slot) })} close={closeMenu} />
    <div className="seats-menu-list seats-model-list" role="menu"
      aria-label={t('{seat}：选择模型', { seat: seatName(menu.slot) })} onKeyDown={menuKeys}>
    <TeamModelOptions state={state} selected={selected} pick={model => pick(menu.slot, model)} lead={role?.kind === 'lead'} />
    {/* A custom name may belong to another CLI; submitCustom refuses one of the running CLI. */}
    {!custom && <button type="button" role="menuitem" className="seats-menu-item" data-custom
      onClick={() => setCustom({ text: '', error: '' })}>{t('其他模型…')}</button>}
    </div>
    {custom && <CustomModel custom={custom} setCustom={setCustom} submit={() => submitCustom(menu.slot)} />}
    {role && <PickerSettings state={state} role={role} />}
  </div>}
  </>;
}

// The box open over the team's selection.
function SelectionBox({ state }: DialogPart) {
  const { selection, source, draft, props } = state, { info, whole, catalog, label } = source, { enabled, scope, config, roles, working } = draft;
  const picked = enabled.filter(role => selection.ids.includes(role.id)), live = !!props.projectId && (scope === 'project' || !whole.config);
  const projectId = live ? props.projectId : undefined;
  if (selection.asking === 'remove') return <BatchRemove roles={picked} team={draft.team} projectId={projectId} cancel={selection.cancel}
    remove={() => { state.roles.removeMany(picked); selection.toggle(); }} />;
  return <BatchModels roles={picked} lead={enabled.find(role => role.kind === 'lead')} team={{ info, catalog, config, roles, working }} label={label}
    projectId={projectId} live={live} menuKeys={state.popup.menuKeys} refusal={state.edits.refusalText} cancel={selection.cancel}
    models={(selected, pick) => <TeamModelOptions state={state} selected={selected} pick={pick} lead={false} />}
    apply={plan => { state.roles.setModels(plan); selection.toggle(); }} />;
}

export function SeatsDialog(props: SeatsDialogProps) {
  const state = useDialogState(props);
  const { catalog, label } = state.source, { working } = state.draft;
  const { dialog, nowOpen, paletteOpen, close } = state.panels, { menu } = state.popup;
  const { editor } = state.roles, { review, selection } = state;
  const { ghost, ghostBox, pointer } = state.drag, { tab, keys } = state;
  const covered = menu || nowOpen || paletteOpen || editor || selection.asking;
  return createPortal(
    <div className="seats-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !covered && !review.busy) close(); }}>
      <div ref={dialog} className="seats-dialog" role="dialog" aria-modal="true" aria-labelledby="seats-title" tabIndex={-1} onKeyDown={keys}>
        <div className="seats-dialog-content" inert={!!editor || !!selection.asking}>
        <DialogHeader state={state} />
        <DialogToolbar state={state} />
        <div className="seats-body">
          <DialogStrip state={state} />
          {review.visible ? <RoutingReview source={state.source.info.routing} roles={state.source.info.roles}
            busy={review.busy} refreshed={review.refreshed} act={review.act}
            close={state.source.info.routing.state === 'rejected' ? review.close : undefined} rawOpen={review.raw} toggleRaw={review.toggle} /> : tab !== 'memory' && <div className="seats-work">
            {tab === 'library' ? <RoleLibrary state={state} /> : <><TeamChart state={state} /><ModelPalette state={state} /></>}
          </div>}
          {props.projectId && <TeamMemoryTab key={props.projectId} projectId={props.projectId} shown={tab === 'memory' && !review.visible}
            conductor={!!state.source.info.conductor} seatName={state.source.seatName} onCount={state.setMemoryCount} onUnsaved={state.setMemoryUnsaved} />}
        </div>
        {!review.visible && <DialogMenu state={state} />}
        {ghost && <span ref={ghostBox} className="seats-ghost" style={{ transform: ghostAt(pointer.current) }} data-family={modelRow(catalog, ghost)?.family}>
          <i className="seats-mk" data-family={modelRow(catalog, ghost)?.family ?? agentOfModel(ghost)} />{label(ghost)}
        </span>}
        </div>
        {selection.asking && <SelectionBox state={state} />}
        {editor && <RoleEditor key={JSON.stringify([editor.id, !!editor.existing])} {...editor} roles={state.draft.roles} taken={state.roles.taken}
          listNotes={adapters().map(({ manifest: { id } }) => <ListNote key={id} state={state} family={id} />)}
          catalog={catalog} models={working} close={state.roles.close} save={state.roles.save} />}
      </div>
    </div>, document.body);
}
