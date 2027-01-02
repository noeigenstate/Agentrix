import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowCounterClockwise, ArrowsClockwise, CaretDown, CheckCircle, Prohibit, SidebarSimple, Warning, X } from '@phosphor-icons/react';
import { modelLabel } from '../../shared/routing-command.ts';
import { useReorder } from '../workspace/useProjectReorder';
import { nativeBridge } from '../native-session/native-bridge.ts';
import type { AgentProvider, SwitchState } from '../../shared/agent-events';
import { agentShortLabel } from '../../shared/agent-label.ts';
import type { ProjectTerminal, RoleConfig, RoutingAction, RoutingConfig, RoutingStop, SeatId, SeatIssue, SeatMap, SeatModel, SeatsInfo, TeamRole, Workspace } from '../../shared/types';
import { t, currentLanguage } from '../../shared/i18n';
import {
  allowedEffortsFor, ageOf, ageChange, menuPlacement, withInstalled, assignCustom, assignListed, assignModel, baselineFor, cleanDraft, configFor, draftRoles, resolveDraftSeats, updateDraftSeats,
  firstRefusal, getSlot, isAvailable, mergeDraft, modelRow, seatOf, sameRoleConfig, saveSeats, startScope, swapSlots, agentOfModel, moveRole,
  displayedSeat, seatSettingText, keepSeat, listReadFailed, runningFast, savedDigest, withSavedDigest, infoFor, withTemplate, roleChanges, movesLead, draftLeads, isSplit, namedRoles, RESEARCHER,
  privateDraft, projectDraft, takeQuit, takeTab, teamColumn, unsavedProjects, windowOpens, DISCUSSION, discussionProblem, discussionRefusal, sameDiscussion,
  type DraftBatch, type DraftMerge, type Drafts, type Edit, type RoleChange, type Scope, type ScopeDraft, type SlotId,
} from './routing-seats';
import { adapters, adapterOfModel } from '../../../electron/features/cli-adapters/registry.mjs';
import { canLead } from '../../../electron/features/cli-adapters/capabilities.mjs';
import { baseSeatId, formatReplicaName, replicaOfSeat } from '../../../electron/features/routing/seat-rules.mjs';
import { checkTeamRules, nextRoleId } from '../../../electron/features/routing/role-rules.mjs';
import { blankDefinition, fitNotes, roleColon, roleDefinition, roleName, RoleEditor, spawnRole } from './RoleEditor';
import { resolveRouting, RoutingReview, routingError, routingLayer } from './RoutingReview';
import { TeamMemoryTab } from '../team-memory/TeamMemoryTab';
import { accessLabel } from './role-definition.ts';
import { BatchNotice, BatchRemove, listed, type TeamSelection } from './SeatsBatch';
import { LeadStop, type CustomText } from './SeatsBatchModels';
import type { ModelPlan } from './seats-batch-models.ts';
import { batchOf, batchWithout, copyId, pickRange, renamedBatch, roomFor, undoBatch, undoLosses, withoutRoles, type Batch, type RolePick } from './seats-batch';
import { catalogError, choiceLabel, DetailsColumn, ListNote, useRenamed, type Renamed } from './SeatsDetails';
import { hasSpoken, withConductor, withPositions } from './seats-draft.ts';
import { ROLE_CARDS, RoleActions, RoleLibrary, TeamRoster } from './SeatsList';
import './seats-dialog.css';

const REFUSALS = {
  'unknown-model': '没有这个模型', unavailable: '不可用', same: '', effort: '这个模型不支持该强度', fast: '这个模型不能开快速', ultrafast: '这个模型不能开极速',
  'invalid-id': '模型名只能含字母、数字和 . : @ + / [ ] - _，以字母或数字开头，最多 160 个字符',
  'not-a-model': '这不是模型名，请填写具体的模型，例如 gpt-6.3-sol',
};
const ageText = (at: number | null) => {
  const { unit, count } = ageOf(at, Date.now());
  return unit === 'never' ? t('未刷新') : unit === 'now' ? t('刚刚') : t(unit === 'min' ? '{count} 分钟前' : unit === 'hour' ? '{count} 小时前' : '{count} 天前', { count });
};

// The words of a notice are made where it is shown, so one that stands follows the language; what main or the system said is a text as it came.
type Words = string | (() => string);
const inWords = (words: Words) => typeof words === 'string' ? words : words();
// aside: what a change could not take along, which the right column says without the words of the change itself.
type Notice = { kind: 'info' | 'ok' | 'error'; text: Words; aside?: Words };
type Menu = { slot: SlotId } & ReturnType<typeof menuPlacement>;
const inside = (node: unknown, target: unknown) => !!node && typeof (node as Node).contains === 'function' && (node as Node).contains(target as Node);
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
  return <div className="seats-tabs" role="tablist" aria-label={t('团队与模型')} onKeyDown={onKeyDown}>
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
  // The member shown first; one the team does not have shows the Orchestrator, as without it.
  seat?: string;
  onClose: () => void;
  onError: (message: string) => void;
  onSaved?: () => void;
};
// The right column's: listsLater reads the model lists anew only once a list opens; resting leaves every change of the shared draft to the open window.
type DraftViewProps = SeatsDialogProps & { listsLater?: boolean; resting?: boolean };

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

// Why this provider's program cannot run any model now, in the owner's language. Main's own reason in a row is English, for the agents that read the list.
function stoppedCli(info: SeatsInfo, family: AgentProvider) {
  const agent = agentShortLabel(family), refused = info.remoteRefusals?.[family];
  if (refused) return refused;
  switch (info.cliStates?.[family] ?? (info.installed[family] ? 'ready' : 'missing')) {
    case 'unknown': return t('正在检查 {agent}…', { agent });
    case 'missing': return t('{agent} 未安装', { agent });
    case 'outdated': return t('{agent} 版本过低', { agent });
    case 'incomplete': return t('{agent} 安装不完整', { agent });
  }
}

const unreadableWords = {
  model: '保存的模型「{value}」不是有效的模型名，请选择一个模型。',
  effort: '保存的强度「{value}」无法识别，请选择一个强度。',
  fast: '保存的速度「{value}」无法识别，请选择一个速度。',
} as const;
// A seat whose settings hold a value that means nothing: main names the value beside its English reason.
type UnreadableIssue = SeatIssue & { unreadable?: Pick<RoutingStop, 'field' | 'value'> };
function wordedIssues(info: SeatsInfo): SeatsInfo {
  const issues = info.issues as UnreadableIssue[] | undefined;
  if (!issues?.some(issue => issue.unreadable)) return info;
  return { ...info, issues: issues.map(issue => issue.unreadable
    ? { ...issue, reason: t(unreadableWords[issue.unreadable.field], { value: issue.unreadable.value }) } as SeatIssue : issue) };
}

// The model list with the reason beside each model that cannot run. In an SSH project main sends the server's own lists,
// which every other window and the start use too. A failed read of a list takes nothing off it (ListNote says it may be out of date).
function pickableCatalog(info: SeatsInfo) {
  const missing = (family: AgentProvider) => stoppedCli(info, family) ?? t('{agent} 未安装', { agent: agentShortLabel(family) });
  return withInstalled(info.catalog, info.installed, missing).map(row => {
    if (listReadFailed(info, row.family)) return { ...row, available: true, reason: undefined };
    const error = info.catalogErrors?.[row.family], blocked = error === 'cli_required' || error === 'cli_outdated';
    if (info.installed[row.family] && blocked) return { ...row, available: false, reason: catalogError(error, adapterOfModel(row.model).manifest.label) };
    return row.available ? row : { ...row, reason: stoppedCli(info, row.family) ?? row.reason };
  });
}

export function useCatalog({ info: given, projectId, terminalId, listsLater }: DraftViewProps) {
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
    if (!listsLater) void refresh(true);
    const off = window.agentrix?.onRouting?.(() => { void loadInfo(); });
    return () => { alive.current = false; off?.(); };
  }, []);
  useEffect(() => { setRefreshed(null); rememberMoved(given); }, [given]);

  // whole: main's answer for the project. info: the same as the edited scope sees it.
  const whole = refreshed ?? given, info = wordedIssues(infoFor(whole, scope));
  // What the dialog shows now, for a save that ends after the render that started it.
  const latest = useRef(whole);
  latest.current = whole;

  const catalog = pickableCatalog(info);
  const roles = whole.roles ?? [];
  const label = (model: string) => modelLabel(catalog, model);

  const refresh = async (opening = false) => {
    // The owner's click says at once that the lists are read, also while it waits for the opening read; the lists stay as they are until the answer.
    const asked = () => { if (!opening) { setRefreshing('manual'); setNotice({ kind: 'info', text: () => t('正在读取…') }); } };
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
        if (!opening) setNotice({ kind: 'ok', text: () => t('模型列表已刷新') });
      }
      else if (!opening) setNotice({ kind: 'error', text: () => t('没有刷新：没有可用的座位信息') });
    } catch (error) {
      if (alive.current) setNotice({ kind: 'error', text: () => t('没有刷新：{message}', { message: error instanceof Error ? error.message : String(error) }) });
    } finally {
      reading.current = null;
      if (alive.current) { setRefreshing(null); if (queued.current) { queued.current = false; void refresh(); } }
    }
  };
  useListAge(info.catalogAt);
  return { info, whole, scope, setScope, latest, catalog, roles, label, notice: notice && { kind: notice.kind, text: inWords(notice.text) }, setNotice, refreshing, refresh, moved, alive, loadInfo,
    remoteRefusals: remote ? info.remoteRefusals ?? {} : {} };
}

// A pane of the project whose session main is moving to the saved settings, or whose last move failed and left the old ones running.
type PaneSwitch = { terminalId: string; sessionId: string | null; state: SwitchState };
const paneSwitch = ({ id, nativeRuntimeSessionId, switchState: state }: ProjectTerminal): PaneSwitch[] =>
  state && (state.phase !== 'stable' || state.outcome === 'failed') ? [{ terminalId: id, sessionId: nativeRuntimeSessionId ?? null, state }] : [];

// What the running sessions did with a save, as main's workspace state tells it: a written file says only that the settings are saved. Nothing
// here starts a switch; 重试切换 asks main again for the failed ones it takes a retry for (main gives those a request id).
export function usePaneSwitches(projectId: string | undefined, setNotice: (notice: Notice | null) => void) {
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
    if (refused && !refused.ok) setNotice({ kind: 'error', text: () => t('没能重试切换：{message}', { message: refused.error }) });
    else if (answers.some(answer => answer.ok && !(answer.value as { accepted?: boolean } | null)?.accepted)) {
      setNotice({ kind: 'error', text: () => t('会话或路由已变化，请查看当前模型路由。') });
    }
  };
  return { moving: moving.length, failed: failed.length, retryable: retryable.length > 0, retrying, retry };
}

type Conflicts = Partial<Record<Scope, boolean>>;

export const changedText = (info: SeatsInfo, scope: Scope) => scope === 'template' || info.routing.remote
  ? t('这份设置已在别处改过，请重新载入后再改。') : routingError({ code: 'file-changed' });

const ELSEWHERE = { removed: '已移除', disabled: '已停用', enabled: '已启用', model: '模型设置已改', name: '已重命名', text: '说明已改' };
const elsewhereText = (change: RoleChange) => change.code === 'access' ? t('权限改为{access}', { access: accessLabel(change.access, t) }) : t(ELSEWHERE[change.code]);

// Takes 恢复默认 back as any batch: what was set since stays. After it a role held nothing, so one set since counts as changed from an empty one.
function undoReset(config: RoutingConfig, batch: DraftBatch): RoutingConfig {
  const after = Object.fromEntries(Object.keys(batch.before).map(id => [id, config.roles[id] && {}]));
  const discussion = config.discussion ?? batch.discussion;
  return { ...undoBatch(config, { ...batch, after }), ...(batch.conductor && { conductor: true }), ...(discussion && { discussion }) };
}

// How many roles, with the mode, the order and how researchers discuss, differ between two cleaned drafts.
function differences(a: RoutingConfig, b: RoutingConfig) {
  const ids = new Set([...Object.keys(a.roles), ...Object.keys(b.roles)]);
  return [...ids].filter(id => !sameRoleConfig(a.roles[id], b.roles[id])).length + Number(!!a.conductor !== !!b.conductor)
    + Number(String(a.order ?? '') !== String(b.order ?? '')) + Number(!sameDiscussion(a.discussion, b.discussion));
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

// The draft on settings that joined the two positions elsewhere: what it changed of the Researcher goes, the rest stays.
function fitted(info: SeatsInfo, draft: ScopeDraft): ScopeDraft {
  const { config, base } = draft;
  if (info.routing.state !== 'trusted' || !isSplit(base.config) || isSplit(configFor(info, 'project'))) return draft;
  return { ...draft, config: { ...config, roles: { ...config.roles, [RESEARCHER]: base.config.roles[RESEARCHER] } } };
}

// The editor still holds the displayed role even if the rest of the draft just finished saving. A batch that undid itself (roles added, then
// removed) changes nothing to save and can still be taken back.
function keepDraft(info: SeatsInfo, draft: ScopeDraft) {
  return draft.editing || draft.batch || unsavedIn(info, draft) ? draft : undefined;
}

// The project's conversations follow a save that split its lead in two or joined the two again. What main says in return, for the owner.
async function followPositions(projectId: string, split: boolean): Promise<Notice | null> {
  const positions = window.agentrix?.leadPositions;
  if (!positions) return null;
  const answer = await (split ? positions.split(projectId) : positions.join(projectId))
    .catch(error => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) }));
  if (!answer.ok) return { kind: 'error', text: () => t(split ? '没有分成两个岗位：{reason}' : '没有合回一个总指挥：{reason}', { reason: t(answer.reason) }) };
  return { kind: 'ok', text: () => t(split ? '已保存。研究员开了新的对话，工程经理的工作没有停。' : '已保存。总指挥接着原来的对话工作。') };
}

// Saves the scope's draft, and holds a close asked for meanwhile until main answers: saved, the dialog goes; not saved, it stays with the
// draft and the reason. `stay` takes that close back: the owner went on editing. closing: 保存并关闭 was chosen, and useDraft saves each scope in turn.
function useSave(source: ReturnType<typeof useCatalog>, { shared, store }: ReturnType<typeof useDraftStore>, { projectId, onError, onSaved, onClose }: SeatsDialogProps) {
  const { latest, alive, setNotice, loadInfo } = source, { sending } = store;
  const [conflicts, setConflicts] = useState<Conflicts>({});
  const setConflict = (scope: Scope, changed: boolean) => setConflicts(previous => ({ ...previous, [scope]: changed }));
  const [slow, setSlow] = useState(false), [discarding, setDiscarding] = useState(false), [closing, setClosing] = useState(false);
  const leaving = useRef(false), detached = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const watch = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSlow(true), 8000);
  };
  const stay = () => { leaving.current = false; setClosing(false); };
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
  const send = async (scope: Scope, config: RoutingConfig, draft: ScopeDraft, last = false) => {
    if (last) leaving.current = true;
    setNotice(null);
    const base = draft.base.digest;
    store.set(previous => ({ ...previous, [scope]: draft }));
    const request = saveSeats(window.agentrix, scope, projectId ?? null, config, base);
    store.send({ scope, config, result: request });
    watch();
    const result = await request;
    const changed = !result.ok && result.error?.code === 'file-changed';
    const failure = result.ok ? null : () => t('没有保存：{message}', { message: changed ? changedText(latest.current, scope)
      : result.error ? routingError(result.error) : result.message });
    const split = isSplit(config), told = result.ok && scope === 'project' && projectId && split !== isSplit(draft.base.config)
      ? await followPositions(projectId, split) : null;
    let loaded: SeatsInfo | undefined;
    if (result.ok && alive.current && !detached.current && !leaving.current) {
      watch();
      loaded = await loadInfo({ scope, config, base, digest: result.digest });
    }
    // A newer version that can be read is merged with the draft (useMerge); without one the draft waits for a reload.
    if (changed) loaded = await loadInfo();
    clearTimeout(timer.current);
    const problem = inWords(failure ?? (told?.kind === 'error' ? told.text : ''));
    // Edits made while the save ran are weighed against the settings main answered with, not those on screen when it began. A shared draft learns of its
    // save also when the view that sent it is gone.
    const settle = () => {
      const info = infoFor(loaded ?? latest.current, scope);
      store.set(previous => {
        const current = previous[scope];
        if (!current) return previous;
        const batch = current.batch === draft.batch ? null : current.batch;
        const updated = result.ok ? { ...current, batch, base: { config, digest: result.digest ?? base } } : current;
        return { ...previous, [scope]: keepDraft(info, updated) };
      });
      store.send(null);
      if (scope === 'project') store.count(unsavedIn(info, store.drafts.project));
    };
    if (!alive.current || detached.current) { if (shared) settle(); if (problem) onError(problem); return; }
    if (result.ok && leaving.current) { onClose(); if (shared) settle(); if (problem) onError(problem); return; }
    if (told) setNotice(told);
    if (failure) {
      stay();
      setNotice({ kind: 'error', text: failure });
    }
    setConflict(scope, changed && savedDigest(infoFor(loaded ?? latest.current, scope), scope) === base);
    settle();
    setDiscarding(false);
    setSlow(false);
  };
  return { sending, conflicts, setConflict, send, leave, stay, slow, discarding, setDiscarding, closing, setClosing };
}

// The team saved from elsewhere, by the Orchestrator or another window, under unsaved edits: its changes are taken over and the edits stay. A role both
// changed differently is asked about, and the save waits for the answer. An open role editor is let be: its role is weighed once it closes.
type MergeProps = { draft?: ScopeDraft; theirs: RoutingConfig; resting: boolean; setDrafts: (change: (previous: Drafts) => Drafts) => void; settled: (merged: DraftMerge) => void };
function useMerge({ info, scope, setNotice }: ReturnType<typeof useCatalog>, { draft, theirs, resting, setDrafts, settled }: MergeProps) {
  const digest = savedDigest(info, scope), read = scope === 'template' || info.routing.remote || info.routing.state === 'trusted';
  const moved = draft && !draft.editing && !resting && read && digest && draft.base.digest !== digest ? draft : undefined;
  const merge = (keep?: 'mine' | 'theirs') => moved && mergeDraft(info, { base: moved.base.config, mine: (scope === 'project' ? fitted(info, moved) : moved).config, theirs }, keep);
  const clashes = merge()?.clashes ?? [];
  const nameIn = (configs: RoutingConfig[]) => {
    const roles = configs.flatMap(config => draftRoles(info, config));
    return (id: SeatId) => { const role = roles.find(item => item.id === id); return role ? roleName(role) : id === RESEARCHER ? t('研究员') : id === DISCUSSION ? t('讨论') : id; };
  };
  // Each role by the name the owner knows, with what the other save did to it: keeping one's own undoes just that.
  const asked = ({ config, base }: ScopeDraft) => {
    const name = nameIn([config, base.config]);
    return listed(clashes.map(id => {
      const changes = roleChanges(info, id, base.config, theirs).map(elsewhereText).join(t('；'));
      return name(id) + (changes && t('（别处：{changes}）', { changes }));
    }));
  };
  const settle = (keep: 'mine' | 'theirs') => {
    const merged = merge(keep);
    if (!moved || !merged) return;
    const own = moved.batch && batchWithout(moved.batch, merged.followed);
    const batch = merged.renamed.reduce((kept, [from, to]) => kept && renamedBatch(kept, from, to, merged.config.roles[to].name), own);
    const kept = keepDraft(info, { config: merged.config, base: { config: theirs, digest }, batch });
    setDrafts(previous => previous[scope] === moved ? { ...previous, [scope]: kept } : previous);
    settled(merged);
    const taken = () => listed(merged.taken.map(nameIn([theirs, moved.base.config])));
    const told = () => [merged.taken.length ? t('团队刚在别处改过，已并入：{names}', { names: taken() }) : t('团队刚在别处改过，已并入'),
      ...merged.renamed.map(([from, to]) => t('同时新加的 {from} 改叫 {to}', { from: moved.config.roles[from].name ?? from, to: merged.config.roles[to].name ?? to })),
      ...(kept ? [t('你的改动还在，尚未保存')] : [])];
    setNotice({ kind: 'info', text: () => told().join(t('；')) });
  };
  useLayoutEffect(() => { if (moved && !clashes.length) settle('mine'); });
  return moved && clashes.length ? { names: asked(moved), settle } : null;
}

// 两个岗位 as the shown draft has it. Only a project on this computer can have it, and is always offered it; the template never.
function draftPositions(info: SeatsInfo, { scope, projectId, config, saved, lead, seats }: {
  scope: Scope; projectId?: string; config: RoutingConfig; saved: RoutingConfig; lead?: TeamRole; seats: SeatMap;
}) {
  const positionable = scope === 'project' && !!projectId && !info.routing.remote, split = positionable && isSplit(config);
  return { positionable, split, wasSplit: positionable && isSplit(saved), ...draftLeads(lead, split, seats) };
}

// Whether the project has a conversation the manager would go on with, looked up as the window opens and as the switch is pressed. Until it is known there is one.
function useSpoken(projectId: string | undefined, split: boolean) {
  const [spoken, setSpoken] = useState(true);
  useEffect(() => {
    const api = window.agentrix;
    if (!projectId || !api?.getState) return;
    let alive = true;
    const look = async () => {
      const state = await api.getState(), project = state.ok && state.value.projects.find(item => item.id === projectId);
      if (!project) return;
      const found = await Promise.all(project.terminals.map(terminal => hasSpoken(terminal, nativeBridge())));
      if (alive) setSpoken(found.includes(true));
    };
    void look().catch(() => {});
    return () => { alive = false; };
  }, [projectId, split]);
  return spoken;
}

// Two positions, or changes left from when there were: the draft the right column and the window share (seats-draft.ts). Else one that lives as long as the window.
function useDraftStore({ info, projectId }: SeatsDialogProps) {
  const [{ shared, store }] = useState(() => {
    const own = projectId ? projectDraft(projectId) : null;
    return own && (info.positions || own.unsaved || own.sending) ? { shared: true, store: own } : { shared: false, store: privateDraft() };
  });
  const [, draw] = useState(0);
  useLayoutEffect(() => store.follow(() => draw(count => count + 1)), [store]);
  return { shared, store };
}

export function useDraft(source: ReturnType<typeof useCatalog>, props: DraftViewProps) {
  const { info, whole, scope, setScope, catalog, alive, setNotice, loadInfo } = source, resting = !!props.resting;
  const own = useDraftStore(props), { shared, store } = own, { drafts, sending } = store, setDrafts = store.set;
  const { conflicts, setConflict, send, leave, stay, slow, discarding, setDiscarding, closing, setClosing } = useSave(source, own, props);
  const original = editedConfig(info, scope);
  const current = drafts[scope] ?? { config: original, base: { config: original, digest: savedDigest(info, scope) } };
  const { config } = current;
  // A watch can see our own write before its reply identifies the new digest.
  const stale = !!conflicts[scope] || !resting && sending?.scope !== scope && current.base.digest !== savedDigest(info, scope);
  const [renamed, setRenamed] = useState<Renamed>(() => new Map());
  // A role now as the other save left it forgets the models it held here; an own role goes on under its new id everywhere.
  const settled = (merged: DraftMerge) => {
    const ids: Renamed = new Map(merged.renamed), kept = Object.entries(store.held[scope] ?? {}).filter(([id]) => !merged.followed.includes(id));
    store.held[scope] = Object.fromEntries(kept.map(([id, seats]) => [ids.get(id) ?? id, seats]));
    if (ids.size) setRenamed(ids);
    setConflict(scope, false);
  };
  const clash = useMerge(source, { draft: drafts[scope], theirs: original, resting: resting || sending?.scope === scope, setDrafts, settled });
  const roles = draftRoles(info, config), working = resolveDraftSeats(info.defaults, roles, config, catalog);
  const positions = draftPositions(info, { scope, projectId: props.projectId, config, saved: current.base.config, lead: roles.find(role => role.kind === 'lead' && role.enabled),
    seats: baselineFor(info, scope) }), { baseline, leads } = positions;
  // The seats main judged: its issues are the project's, never the template's beside it.
  const accepted = scope === 'project' ? baseline : baselineFor(info, 'project');
  const enabled = roles.filter(role => role.enabled), live = Object.fromEntries([...enabled, ...leads].flatMap(role => working[role.id] ? [[role.id, working[role.id]]] : []));
  const team = enabled.filter(role => role.kind !== 'lead').map(role => role.id);
  const clean = cleanDraft(info, config);
  const changes = (key: Scope) => {
    const draft = drafts[key], on = infoFor(whole, key);
    return sending?.scope === key ? unsavedIn(on, draft, sending.config) : unsavedIn(on, draft && key === 'project' ? fitted(on, draft) : draft);
  };
  const unsaved = { project: changes('project'), template: changes('template') };
  const count = unsaved[scope], dirty = count > 0;
  useLayoutEffect(() => { if (!resting) store.count(unsaved.project); });
  // Either scope's draft: 保存并关闭 saves both. The template reaches the project only while that has no settings of its own.
  const moves = (key: Scope, seat?: SeatId) => { const draft = drafts[key]; return !!draft && movesLead(infoFor(whole, key), draft.base.config, draft.config, seat); };
  const leadMoves = moves('project') || !whole.config && moves('template');
  // The Researcher's reply stops too when its seat goes: joined again, its conversation is put away.
  const researcherMoves = positions.wasSplit && (!positions.split || moves('project', RESEARCHER));
  const teamError = checkTeamRules(roles);
  // As main does, a save judges only the choices the roles hold themselves: one that follows another role's model has none.
  const readers = enabled.filter(role => role.kind !== 'lead' && roleDefinition(role).access === 'read');
  const discussion = { readers, problem: discussionProblem(clean.discussion, readers, model => modelRow(catalog, model), model => allowedEffortsFor(model, catalog)),
    changed: !sameDiscussion(clean.discussion, cleanDraft(info, current.base.config).discussion) };
  const refusal = firstRefusal(Object.fromEntries(Object.entries(live).filter(([id]) => config.roles[id]?.model)), catalog, original.roles)
    ?? (discussion.changed ? discussionRefusal(discussion.problem) : null);
  const createFile = scope === 'project' && !info.routing.remote && info.routing.state === 'absent';
  const { state: routingState, actions } = info.routing;
  const mayOverwrite = scope === 'template' || routingState === 'trusted' || routingState === 'absent' ||
    routingState === 'rejected' && actions.includes('overwrite');
  const modeTurnedOn = store.modeBy[scope] === 'member' && !!config.conductor && !current.base.config.conductor;
  // The first member turns conductor mode on in the same change, and takes that along when it goes again. Once the owner used the switch, only the owner does.
  const withMode = (next: RoutingConfig): RoutingConfig => {
    const members = draftRoles(info, next).some(role => role.enabled && role.kind !== 'lead');
    if (modeTurnedOn && !members) return { ...next, conductor: false };
    if (!members || team.length || config.conductor || next.conductor || store.modeBy[scope] === 'owner') return next;
    store.modeBy[scope] = 'member';
    return { ...next, conductor: true };
  };
  const switchMode = () => {
    store.modeBy[scope] = 'owner';
    putConfig(withConductor(config, !config.conductor));
  };
  // Conductor mode is then no longer the first member's to take along.
  const switchPositions = () => {
    if (!positions.split) store.modeBy[scope] = config.conductor ? 'owner' : 'positions';
    putConfig(withPositions(config, !positions.split));
  };
  const modeWithPositions = store.modeBy[scope] === 'positions' && positions.split && !positions.wasSplit;
  const setConfig = (next: RoutingConfig, editing = false, batch = current.batch) => putConfig(withMode(next), editing, batch);
  const putConfig = (next: RoutingConfig, editing = false, batch = current.batch) => {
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
  const heldSeats = (slot: SlotId) => store.held[scope]?.[slot] ?? [];
  const hold = (slots: SlotId[]) => {
    store.held[scope] = { ...store.held[scope], ...Object.fromEntries(slots.map(slot => [slot, keepSeat(heldSeats(slot), working[slot])])) };
  };
  const reset = () => {
    store.held[scope] = {};
    const next: RoutingConfig = { roles: {} }, names = namesOf(roles.filter(role => config.roles[role.id]));
    putConfig(next, false, { ...batchOf('set', names, { config, working, team }, next), reset: true, conductor: !!config.conductor, discussion: config.discussion });
    setDiscarding(false);
    setNotice(null);
  };
  const reload = async () => {
    if (!await loadInfo() || !alive.current) return;
    setDrafts(previous => previous[scope] === drafts[scope] ? { ...previous, [scope]: undefined } : previous);
    store.held[scope] = {};
    setConflict(scope, false);
    setNotice({ kind: 'ok', text: () => t('已重新载入配置') });
  };
  // 放弃: the settings as they are saved, or on their way to main.
  const drop = () => { store.drop(); setConflict(scope, false); setNotice(null); };
  const discard = () => { if (shared) store.drop(); leave(); };
  // What the right column holds stays there as the window closes.
  const stays = shared && teamColumn()?.projectId === props.projectId;
  const blocked = resting || stale || !!refusal || !!teamError || !mayOverwrite;
  const save = async (last = false) => {
    if ((dirty || createFile) && !blocked && !sending) await send(scope, clean, current, last);
  };
  const saveAndClose = () => { setDiscarding(false); setClosing(true); };
  // One scope after the other. One that cannot be saved stays in view, where the strip says why; a failed save ends it too (useSave).
  useEffect(() => {
    if (!closing || sending) return;
    const other: Scope = scope === 'project' ? 'template' : 'project';
    if (dirty && blocked) stay();
    else if (dirty) void save(!unsaved[other]);
    else if (unsaved[other]) setScope(other);
    else leave();
  });
  return {
    ...positions, researcherMoves, switchPositions, accepted, working, roles, config, enabled, team, dirty, count, leadMoves, refusal, teamError,
    scope, renamed, batch: current.batch, saving: !!sending, createFile, mayOverwrite, stale, clash,
    // Nothing newer can be read, or the file is gone: only a reload goes on.
    outdated: stale && !clash && !current.editing, reload,
    unsaved, hasDrafts: unsaved.project + unsaved.template > 0, asks: unsaved.template > 0 || unsaved.project > 0 && !stays, store, shared, clean, saved: current.base.config,
    canReset: Object.keys(clean.roles).length > 0 || !!clean.conductor || !!clean.order || !!clean.discussion, discussion,
    discardShown: discarding, setDiscarding, blocked, saveAndClose, modeTurnedOn, modeWithPositions,
    switchMode, setDraft, heldSeats, hold, setConfig, putConfig, changeScope: setScope, reset, save, stay, leave, drop, discard, slow,
  };
}

export function routingNames(source: ReturnType<typeof useCatalog>, draft: ReturnType<typeof useDraft>) {
  // A temporary replica's memory entries (developer#2) name its base role with the number: 开发 #2.
  const seatName = (id: SeatId) => {
    const base = baseSeatId(id), role = draft.leads.find(item => item.id === base) ?? draft.roles.find(item => item.id === base) ?? source.roles.find(item => item.id === base);
    return role ? formatReplicaName(roleName(role), replicaOfSeat(id)) : id === DISCUSSION ? t('讨论') : id;
  };
  return { seatName };
}

function usePanels({ asks, discardShown, setDiscarding, leave, slow, stay }: ReturnType<typeof useDraft>) {
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  const [nowOpen, setNowOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const nowBox = useRef<HTMLDivElement>(null), nowButton = useRef<HTMLButtonElement>(null), paletteButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!nowOpen) return;
    const outside = (event: Event) => {
      if (!inside(nowBox.current, event.target) && !inside(nowButton.current, event.target)) setNowOpen(false);
    };
    document.addEventListener('mousedown', outside, true);
    return () => document.removeEventListener('mousedown', outside, true);
  }, [nowOpen]);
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
  // A focused button that becomes disabled or goes away with any change (保存, a retired role's 停用) leaves the focus on the page, where Esc and Tab miss the dialog.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (active && (active === document.body || active.matches(':disabled'))) dialog.current?.focus({ preventScroll: true });
  });
  // Closing with an unsaved draft asks once, inline.
  const close = () => { if (!slow && (!asks || discardShown)) leave(); else ask(); };
  const ask = () => {
    if (discardShown) return;
    stay();
    beforeDiscard.current = focused();
    setDiscarding(true);
  };
  const focused = () => {
    const panel = dialog.current, active = document.activeElement;
    return panel && active !== panel && panel.contains(active) ? active as HTMLElement : null;
  };
  return { nowOpen, setNowOpen, paletteOpen, setPaletteOpen, nowBox, nowButton, paletteButton, folds, setFolds, dialog, keepButton, close, ask, focused };
}

const ITEMS = ':is([role="menuitemradio"], [role="menuitem"]):not(:disabled)';

// The role menu of a ⋯, and the member whose details show beside the list.
function useMenu({ setNowOpen, dialog }: ReturnType<typeof usePanels>, renamed: Renamed, seat?: string) {
  const [menu, setMenu] = useState<Menu | null>(null), [chosen, setChosen] = useState<SlotId | null>(seat ?? null);
  const [custom, setCustom] = useState<CustomText | null>(null), [modelFolds, setModelFolds] = useState<Record<string, boolean>>({}), [, redraw] = useState(0);
  useRenamed(renamed, now => { setMenu(open => open && { ...open, slot: now(open.slot) }); setChosen(slot => slot && now(slot)); });
  const menuBox = useRef<HTMLDivElement>(null), opener = useRef<HTMLElement | null>(null), detailsBox = useRef<HTMLElement>(null);
  // What the next draw does with the model the member runs: brings it into view, and with the keyboard into focus.
  const wanted = useRef<'look' | 'focus' | null>('look');
  useEffect(() => {
    const box = detailsBox.current;
    if (!wanted.current || !box) return;
    const row = box.querySelector<HTMLElement>('[data-assign][aria-checked="true"]') ?? (wanted.current === 'focus' ? box.querySelector<HTMLElement>(ITEMS) : null);
    if (wanted.current === 'focus') row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: 'nearest' });
    wanted.current = null;
  });
  useEffect(() => {
    if (!menu) return;
    (menuBox.current?.querySelector<HTMLElement>(ITEMS) ?? menuBox.current?.querySelector<HTMLElement>('[data-menu-close]'))?.focus({ preventScroll: true });
    // A click anywhere outside the open menu (and not on the button that opened it, which toggles it) closes it.
    const outside = (event: Event) => { if (!inside(menuBox.current, event.target) && !inside(opener.current, event.target)) closeMenu(); };
    document.addEventListener('mousedown', outside, true);
    window.addEventListener('resize', closeMenu);
    return () => {
      document.removeEventListener('mousedown', outside, true);
      window.removeEventListener('resize', closeMenu);
    };
  }, [menu?.slot]);
  const choose = (slot: SlotId, byKey: boolean) => { setMenu(null); setCustom(null); setChosen(slot); wanted.current = byKey ? 'focus' : 'look'; redraw(count => count + 1); };
  const toCurrent = () => { wanted.current = 'focus'; redraw(count => count + 1); };
  // The same button again closes its menu; another button moves it.
  const openMenu = (slot: SlotId, button: HTMLElement) => {
    if (menu?.slot === slot) { closeMenu(); return; }
    const box = button.getBoundingClientRect();
    opener.current = button;
    setNowOpen(false);
    setMenu({ slot, ...menuPlacement({ right: box.right, top: box.top, bottom: box.bottom }, { width: window.innerWidth, height: window.innerHeight }, 7) });
  };
  const closeMenu = () => { setMenu(null); opener.current?.focus({ preventScroll: true }); };
  const menuKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(ITEMS));
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    event.preventDefault();
    const next = items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length];
    next.focus({ preventScroll: true });
    next.scrollIntoView?.({ block: 'nearest' });
  };
  // Escape goes back the way the keyboard came: from the typed name to the list, from the details to their member.
  const detailsKeys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || menu) return;
    const member = dialog.current?.querySelector<HTMLElement>(`[data-pick="${detailsBox.current?.dataset.details}"]`);
    if (custom) { setCustom(null); toCurrent(); } else if (member) member.focus({ preventScroll: true }); else return;
    event.stopPropagation();
  };
  return { menu, setMenu, custom, setCustom, menuBox, openMenu, closeMenu, menuKeys, modelFolds, setModelFolds, chosen, setChosen, choose, detailsBox, detailsKeys, toCurrent };
}

export function choiceActions(
  source: ReturnType<typeof useCatalog> & ReturnType<typeof routingNames>, draft: ReturnType<typeof useDraft>, popup: Pick<ReturnType<typeof useMenu>, 'custom' | 'setCustom' | 'toCurrent'>,
) {
  const { info, label, seatName, catalog, setNotice } = source;
  const { working, setDraft, heldSeats, setDiscarding } = draft;
  const { custom, setCustom, toCurrent } = popup;
  const modelReason = (slot: SlotId, model?: string) => model && draft.leads.some(role => role.id === slot)
    && !canLead(adapterOfModel(model).manifest) ? t('此 CLI 当前只能用于被派出的角色。') : undefined;
  const refusalText = (result: Extract<Edit, { ok: false }>, model: string) => {
    if (result.reason === 'same') return null;
    if (result.reason === 'unavailable') return t('{model}（{reason}）不能放入座位', { model: label(model), reason: modelRow(catalog, model)?.reason ?? t(REFUSALS.unavailable) });
    return t(REFUSALS[result.reason]);
  };
  // The model a role shows by default, picked: nothing changes on screen, and the role now keeps it.
  const chosen = (result: Edit, slot: SlotId): Edit =>
    !result.ok && result.reason === 'same' && !draft.config.roles[slot]?.model ? { ok: true, map: working } : result;
  const apply = (result: Edit, success: () => string, model = '', slot?: SlotId, aside?: () => string) => {
    if (result.ok) { setDraft(result.map, slot); setDiscarding(false); setNotice({ kind: 'info', text: success, ...(aside && { aside }) }); return; }
    if (refusalText(result, model)) setNotice({ kind: 'error', text: () => refusalText(result, model) ?? '' });
  };
  const assigned = (result: Edit, slot: SlotId, model: string) => {
    const seat = getSlot(working, slot), notes = () => result.ok && seat ? fitNotes(catalog, { ...seat, fast: runningFast(info, seat) }, result.map[slot]) : [];
    apply(result, () => [t('草稿 · {seat} 换成 {model}', { seat: seatName(slot), model: choiceLabel(catalog, model) }), ...notes()].join(t('；')), model, slot,
      notes().length ? () => notes().join(t('；')) : undefined);
  };
  // place: how the list the model comes from is read. Only the model list has a row for an alias beside its release.
  const assign = (slot: SlotId, model: string, place = assignListed) => {
    const reason = () => modelReason(slot, model) ?? '';
    if (reason()) { setNotice({ kind: 'error', text: reason }); return; }
    assigned(chosen(place(working, slot, model, catalog, heldSeats(slot)), slot), slot, model);
  };
  const swap = (from: SlotId, slot: SlotId) => {
    const reason = () => modelReason(from, getSlot(working, slot)?.model) ?? modelReason(slot, getSlot(working, from)?.model) ?? '';
    if (reason()) { setNotice({ kind: 'error', text: reason }); return; }
    const swapped = swapSlots(working, from, slot, catalog);
    // Each model takes along the speed it runs at: one saved but shown as off could not be turned off in its new role.
    const moved = (id: SlotId): SeatMap => swapped.ok ? { [id]: { ...swapped.map[id], fast: runningFast(info, swapped.map[id]) } } : {};
    const result: Edit = swapped.ok ? { ok: true, map: { ...swapped.map, ...moved(from), ...moved(slot) } } : swapped;
    // A place that cannot keep its Ultracode with the other model says so.
    const lost = () => result.ok ? [from, slot].flatMap(id => fitNotes(catalog, { ...result.map[id], ultracode: working[id]?.ultracode }, result.map[id])) : [];
    apply(result, () => [t('草稿 · {first} 与 {second} 互换了模型', { first: seatName(from), second: seatName(slot) }), ...lost()].join(t('；')));
  };
  const drop = (slot: SlotId, model: string, from: SlotId | null) => { if (from) swap(from, slot); else assign(slot, model, assignModel); };
  // 其他模型…: a refused id stays in the box with its reason; an accepted one is assigned like a listed model.
  const submitCustom = (slot: SlotId) => {
    const model = (custom?.text ?? '').trim();
    const reason = modelReason(slot, model);
    if (reason) { setCustom({ text: model, error: reason }); return; }
    const result = chosen(assignCustom(working, slot, model, catalog, heldSeats(slot)), slot);
    if (!result.ok && result.reason !== 'same') { setCustom({ text: model, error: refusalText(result, model) ?? '' }); return; }
    assigned(result, slot, model);
    setCustom(null); toCurrent();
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

const namesOf = (roles: TeamRole[]): Batch['names'] => Object.fromEntries(roles.map(role => [role.id, roleName(role)]));
type EditorState = { id: string; initial: RoleConfig; existing?: TeamRole };

export function useRoleActions(source: ReturnType<typeof useCatalog>, draft: ReturnType<typeof useDraft>, { dialog }: Pick<ReturnType<typeof usePanels>, 'dialog'>) {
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
      id: role.id, existing: role,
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
    source.setNotice({ kind: 'info', text: () => t('草稿 · 已派遣 {seat}', { seat: name }) });
  };
  const setBatch = (kind: Batch['kind'], names: Batch['names'], config: RoutingConfig) => {
    source.setNotice(null);
    draft.setConfig(config, false, batchOf(kind, names, draft, config));
  };
  // The library's ticked roles in one change: a role that is off joins the team itself, the rest of its number are copies.
  const addMany = (picks: RolePick[]) => {
    const names: Batch['names'] = {};
    let { config } = draft;
    for (const { role, count } of picks) {
      let after = role.id;
      if (!role.enabled) {
        config = { ...config, roles: { ...config.roles, [role.id]: { ...config.roles[role.id], enabled: true } } };
        names[role.id] = roleName(role);
      }
      for (let left = role.enabled ? count : count - 1; left > 0; left--) {
        const copy = copied(config, role, after);
        config = copy.config; after = copy.id;
        names[copy.id] = copy.name;
      }
    }
    if (Object.keys(names).length) setBatch('add', names, config);
  };
  const room = (picks: RolePick[]) => roomFor(picks, { enabled: draft.enabled, working: draft.working, catalog: source.catalog, taken,
    remote: draft.scope === 'project' && source.info.routing.remote });
  const removeMany = (roles: TeamRole[]) => {
    const gone = roles.filter(role => !role.locked.includes('enabled'));
    if (gone.length) setBatch('remove', namesOf(gone), withoutRoles(draft.config, gone));
  };
  const setModels = ({ changed, config }: ModelPlan) => {
    draft.hold(changed.map(({ role }) => role.id));
    setBatch('set', namesOf(changed.map(({ role }) => role)), config);
  };
  const undo = () => {
    const { batch, config } = draft;
    if (!batch) return;
    // The draft comes back as it was: its members do not turn conductor mode on as new ones would.
    if (batch.reset) draft.putConfig(undoReset(config, batch), false, null); else draft.setConfig(undoBatch(config, batch), false, null);
    source.setNotice({ kind: 'info', text: () => t(batch.reset ? '草稿 · 已撤回恢复默认' : '草稿 · 已撤回这批改动') });
  };
  const change = (role: TeamRole, value: RoleConfig) => draft.setConfig({
    ...draft.config, roles: { ...draft.config.roles, [role.id]: { ...draft.config.roles[role.id], ...value } },
  });
  const save = (id: string, value: RoleConfig) => {
    draft.setConfig({ ...draft.config, roles: { ...draft.config.roles, [id]: value } });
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
    source.setNotice({ kind: 'info', text: () => t('草稿 · {seat} 移到第 {index} 位', { seat: roleName(role), index: order.indexOf(role.id) + 1 }) });
  };
  return { editor, taken, close, edit, create, spawn, room, addMany, removeMany, setModels, undo, change, save, remove, arrange, move };
}

type Selecting = { ids: SeatId[]; anchor: SeatId | null; asking: boolean };

// 选择: the members picked to go or be set together. It ends when the team is out of sight; the orchestrator is never among them.
function useTeamSelection({ team, config, renamed }: ReturnType<typeof useDraft>, { dialog }: ReturnType<typeof usePanels>, shown: boolean): TeamSelection {
  const [selecting, setSelecting] = useState<Selecting | null>(null);
  useRenamed(renamed, now => setSelecting(held => held && { ...held, ids: held.ids.map(now), anchor: held.anchor && now(held.anchor) }));
  const on = !!selecting && shown && !!config.conductor && team.length > 0;
  const ids = on ? team.filter(id => selecting.ids.includes(id)) : [], asking = on && ids.length > 0 && selecting.asking;
  const step = asking ? 2 : on ? 1 : 0, before = useRef(step);
  const focus = (selector: string) => dialog.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  useEffect(() => {
    const from = before.current, panel = dialog.current, active = document.activeElement;
    before.current = step;
    if (selecting && !on) setSelecting(null);
    // The part that held the focus is gone with its step: the first member takes it, and on the way back the button that led there.
    if (from === step || !panel || active !== panel && active !== document.body) return;
    focus(step === 0 ? '[data-team-select], [role="tab"][aria-selected="true"]' : from === 0 ? '[data-select-role]' : '[data-batch-remove]');
  }, [step, selecting, on]);
  const set = (patch: Partial<Selecting>) => setSelecting(previous => previous && { ...previous, ...patch });
  return {
    on, ids, asking, toggle: () => setSelecting(on ? null : { ids: [], anchor: null, asking: false }),
    pick: (id, shift) => set({ ids: pickRange(team, ids, selecting?.anchor ?? null, id, shift), anchor: id }),
    all: () => set({ ids: team }), clear: () => set({ ids: [], anchor: null }), ask: () => set({ asking: true }), cancel: () => set({ asking: false }),
    toSettings: () => focus('[data-batch-model]'), toBar: () => focus('[data-batch-models]'),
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
      if (!result.ok) source.setNotice({ kind: 'error', text: () => routingError(result) });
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

// The names of these projects, as main has them when they are asked for; none until it answers.
function useProjectNames(ids: string[]) {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map()), key = ids.join('\n');
  useEffect(() => {
    if (!key) return;
    let alive = true;
    void window.agentrix?.getState?.().then(state => { if (alive && state.ok) setNames(new Map(state.value.projects.map(({ id, name }) => [id, name]))); }, () => {});
    return () => { alive = false; };
  }, [key]);
  return ids.flatMap(id => names.get(id) ?? []);
}

// The app is about to quit or to install an update: main asks once about what is not saved here (editor-guard.cjs) and waits for the answer. The dialog's own
// question asks it, or that of the role editor open over it. Either answer only takes the question away: a later one can still keep the app, and the changes with it.
// Other projects' right columns may hold unsaved changes too: the window asks for them as well, and names every project whose changes would go.
type QuitDraft = ReturnType<typeof useDraft> & { memoryUnsaved: boolean };
function useQuitQuestion(draft: QuitDraft, panels: ReturnType<typeof usePanels>, roles: ReturnType<typeof useRoleActions>, clear: () => void, projectId?: string) {
  const bridge = (): Window['agentrix'] | undefined => window.agentrix;
  const [editorDirty, setEditorDirty] = useState(false), [asked, setAsked] = useState(false), pending = useRef<string | null>(null), from = useRef<HTMLElement | null>(null);
  const others = unsavedProjects().filter(id => id !== projectId);
  const unsaved = draft.hasDrafts || editorDirty || others.length > 0, shown = asked && (!!roles.editor || draft.discardShown);
  const answer = (accepted: boolean) => {
    const id = pending.current;
    pending.current = null;
    setAsked(false);
    if (id !== null) bridge()?.editorCloseResult(id, accepted);
  };
  const settle = (accepted: boolean) => { answer(accepted); draft.setDiscarding(false); };
  const keep = () => settle(false), discard = () => settle(true);
  const hear = useRef((_id: string | null) => {});
  hear.current = id => {
    if (id === null) { if (pending.current === null) return; pending.current = null; keep(); return; }
    pending.current = id;
    if (!unsaved) { answer(true); return; }
    from.current = panels.focused();
    setAsked(true);
    clear();
    if (!roles.editor) panels.ask();
  };
  useEffect(() => { bridge()?.teamDirty?.(unsaved); }, [unsaved]);
  useEffect(() => {
    const api = bridge(), off = api?.onTeamClose?.(id => hear.current(id)), closes = windowOpens(), asked = takeQuit();
    if (asked !== null) hear.current(asked);
    return () => { off?.(); answer(false); api?.teamDirty?.(false); closes(); };
  }, []);
  // Whatever else takes the question away, a save or another change, is no leave to go.
  useEffect(() => { if (asked && !shown) answer(false); }, [asked, shown]);
  const here = draft.unsaved.project > 0 || draft.memoryUnsaved || editorDirty && draft.scope === 'project';
  const template = draft.unsaved.template > 0 || editorDirty && draft.scope === 'template';
  const ids = shown ? [...(here && projectId ? [projectId] : []), ...others] : [], names = useProjectNames(ids);
  const lost = ids.length && !names.length ? [] : [...names, ...(template ? [t('我的默认模板')] : [])];
  return { shown, keep, discard, from: from.current, setEditorDirty, lost: lost.length ? t('未保存的修改在：{names}。', { names: listed(lost) }) : null,
    discardWord: t(ids.length + Number(template) > 1 ? '放弃全部修改' : '放弃修改') };
}

// The window goes and a shared draft stays: with no editor open over it, without the template's part, and only while it holds a change.
function useSharedEnd({ shared, store }: ReturnType<typeof useDraft>) {
  useEffect(() => () => {
    if (shared) store.set(({ project }) => project && (store.unsaved || store.sending) ? { project: { ...project, editing: false } } : {});
  }, [shared, store]);
}

function useDialogState(props: SeatsDialogProps) {
  const [memoryUnsaved, setMemoryUnsaved] = useState(false);
  const catalog = useCatalog(props), seatDraft = useDraft(catalog, props);
  const draft = { ...seatDraft, hasDrafts: seatDraft.hasDrafts || memoryUnsaved, asks: seatDraft.asks || memoryUnsaved, memoryUnsaved };
  useSharedEnd(seatDraft);
  const switches = usePaneSwitches(props.projectId, catalog.setNotice), spoken = useSpoken(props.projectId, seatDraft.split);
  const source = { ...catalog, ...routingNames(catalog, draft) };
  const panels = usePanels(draft), popup = useMenu(panels, draft.renamed, props.seat);
  const roles = useRoleActions(source, draft, panels), review = useRoutingReview(source, draft, props.projectId);
  useEffect(() => {
    if (!review.visible) return;
    popup.setMenu(null);
  }, [review.visible]);
  const edits = choiceActions(source, draft, popup), drag = useModelDrag(source.catalog, edits.drop);
  const [tab, setTab] = useState<Tab>(() => takeTab() ?? 'team'), [memoryCount, setMemoryCount] = useState<number>();
  const switchTab = (next: Tab) => {
    popup.setMenu(null); panels.setPaletteOpen(false);
    if (next === 'memory') panels.setNowOpen(false);
    setTab(next);
  };
  // Without conductor mode only the lead can be set: the members rest, their details too.
  useEffect(() => { if (!draft.config.conductor) popup.setChosen(null); }, [draft.config.conductor]);
  const shown = [...draft.leads, ...draft.enabled].find(role => role.id === popup.chosen) ?? draft.leads[0];
  const choose = (slot: SlotId, byKey: boolean) => { panels.setPaletteOpen(false); popup.choose(slot, byKey); };
  const reorder = useReorder(!!draft.config.conductor && tab === 'team' && !review.visible, draft.scope, draft.team,
    ids => { roles.arrange(ids); return Promise.resolve(); }, ROLE_CARDS);
  const selection = useTeamSelection(draft, panels, tab === 'team' && !review.visible);
  const { dialog, nowOpen, nowButton, paletteOpen, paletteButton, setNowOpen, setPaletteOpen } = panels;
  const { menu, closeMenu } = popup;
  const quit = useQuitQuestion(draft, panels, roles, () => { popup.setMenu(null); setNowOpen(false); if (selection.asking) selection.cancel(); }, props.projectId);
  // While the app waits for an answer, closing the dialog is none: it takes the question away and nothing else.
  const close = quit.shown ? quit.keep : panels.close;
  const { discardShown, setDiscarding } = draft;
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (review.busy) return;
      if (menu) closeMenu();
      else if (selection.asking) selection.cancel();
      else if (discardShown) setDiscarding(false);
      else if (nowOpen) { setNowOpen(false); nowButton.current?.focus(); }
      else if (selection.on) selection.toggle();
      else if (paletteOpen) { setPaletteOpen(false); paletteButton.current?.focus(); }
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
  // An open role editor holds the focus: the rest of the dialog rests.
  const covered = !!roles.editor;
  return { props, source, draft, spoken, switches, panels: { ...panels, close }, quit, popup, edits, drag, reorder, selection, tab, switchTab, keys, roles, review, shown, choose, covered,
    memoryCount, setMemoryCount, setMemoryUnsaved };
}
export type DialogState = ReturnType<typeof useDialogState>;
export type DialogPart = { state: DialogState };

// Says what is saved and how much is not; what the running sessions did with a save is the strip's (PaneSwitches).
function RoutingStatus({ state }: DialogPart) {
  const { info } = state.source, { dirty, count, saving, slow } = state.draft;
  const reviewStatus = state.review.visible && (info.routing.state === 'pending' ? '等你确认' : info.routing.state === 'invalid' ? '文件未应用' : null);
  const settled = !saving && !reviewStatus && !dirty;
  return <span className={`seats-effective${settled ? ' is-saved' : ''}`} data-routing-status role="status">
    {saving ? t(slow ? '保存还没有结果' : '正在保存…') : reviewStatus ? t(reviewStatus) : dirty ? <>
      <span aria-hidden="true">●</span>{count === 1 ? t('1 处改动未保存') : t('{count} 处改动未保存', { count })}
    </> : <><span aria-hidden="true">✓</span>{t('已保存')}</>}
  </span>;
}

// The running sessions after a save: still stopping and switching, or left on the old settings, with 重试切换 where main takes one.
export function PaneSwitches({ state }: { state: Pick<DialogState, 'switches'> }) {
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
  const { scope, changeScope, saving, dirty, canReset, createFile, blocked, save, unsaved } = state.draft;
  const { projectId } = state.props;
  const { routing } = info;
  const switchScope = (scope: Scope) => { state.switchTab('team'); changeScope(scope); };
  const { busy } = state.review;
  const createHint = t('创建 .agentrix/routing.json。');
  // Each scope keeps its own draft: a scope with changes not saved says so on its own button, the one shown or not.
  const unsavedNote = (key: Scope) => unsaved[key] > 0 && <span className="seats-chg" title={t('未保存')} data-scope-unsaved={key}>●
    <span className="seats-sr-only">{t('未保存')}</span></span>;
  // Team memory belongs to a project: the template alone has none.
  const tabs: Tab[] = projectId ? ['team', 'library', 'memory'] : ['team', 'library'];
  const counts = { team: state.draft.enabled.length + (state.draft.split ? 1 : 0), library: state.draft.roles.length, memory: state.memoryCount };
  return <header className="seats-head" inert={state.covered || undefined}>
    <h2 id="seats-title">{t('团队与模型')}</h2>
    {!state.review.visible && <RoutingTabs tab={state.tab} tabs={tabs} choose={state.switchTab} counts={counts} />}
    <div className="seats-head-actions">
      <div className="seats-sources" role="group" aria-label={t('设置范围')}>
        {projectId && <button type="button" className="seats-btn" data-scope="project" aria-pressed={scope === 'project'}
          data-routing-source={scope === 'project' ? routing.layer : undefined}
          title={routing.remote ? undefined : `${routingLayer(routing)} · .agentrix/routing.json`} disabled={busy} onClick={() => switchScope('project')}>
          {t('本项目')}{routing.remote && <span className="seats-scope-note">{t('SSH（本机设置）')}</span>}{unsavedNote('project')}</button>}
        <button type="button" className="seats-btn" data-scope="template" aria-pressed={scope === 'template'}
          title={t('新项目默认沿用此模板')} disabled={busy} onClick={() => switchScope('template')}>{t('我的默认模板')}{unsavedNote('template')}</button>
      </div>
      <RoutingStatus state={state} />
      <button type="button" className="seats-btn" data-reset title={t('恢复默认')} disabled={busy || !canReset || state.review.visible}
        onClick={() => { state.popup.setMenu(null); state.draft.reset(); }}>
        <ArrowCounterClockwise size={16} aria-hidden="true" /><span className="seats-reset-word">{t('恢复默认')}</span>
      </button>
      <button type="button" className={`seats-btn${(dirty || saving) && !state.review.visible ? ' is-primary' : ''}`} data-save aria-busy={saving}
        disabled={(!dirty && !createFile) || blocked || saving || busy || state.review.visible}
        title={createFile ? createHint : undefined} aria-describedby={createFile ? 'seats-create-hint' : undefined} onClick={() => { void save(); }}>{t('保存')}</button>
      {createFile && <span id="seats-create-hint" className="seats-sr-only">{createHint}</span>}
    </div>
    <button type="button" className="seats-btn is-icon" aria-label={t('关闭')} disabled={busy} onClick={close}><X size={16} aria-hidden="true" /></button>
  </header>;
}

// The bar below: this conversation's seats, the 模型盘, what the last press did, and the model list's age. Team memory has none of these but the words.
function DialogFoot({ state }: DialogPart) {
  const { info, catalog, refresh, refreshing, notice } = state.source, { selection, tab, covered } = state;
  const { nowButton, nowOpen, setNowOpen, paletteButton, paletteOpen, setPaletteOpen } = state.panels;
  const catalogs = adapters().flatMap(({ manifest: { id, shortLabel, models: { fallback } } }) =>
    fallback || catalog.some(row => row.family === id && row.available && row.listed !== false) ? [{ shortLabel, at: info.catalogAt?.[id] ?? null }] : []);
  const latest = Math.max(...catalogs.map(({ at }) => at ?? 0)) || null, routing = tab !== 'memory', told = notice && notice.kind !== 'error' ? notice : null;
  if (!routing && !told) return null;
  const tray = paletteOpen && !selection.on;
  // The tray and the picked members' settings share the right column.
  const toggleTray = () => { if (selection.on) selection.toggle(); setPaletteOpen(!tray); };
  return <div className="seats-toolbar" inert={covered || undefined}>
    {routing && <button type="button" ref={nowButton} className="seats-btn" data-now aria-expanded={nowOpen}
      onClick={() => setNowOpen(!nowOpen)}>{t('本次对话')}<CaretDown size={16} aria-hidden="true" /></button>}
    {tab === 'team' && !state.review.visible && <button type="button" ref={paletteButton} className="seats-btn" data-palette-toggle aria-expanded={tray}
      aria-controls="seats-model-tray" onClick={toggleTray}><SidebarSimple size={16} aria-hidden="true" />{t('模型盘')}</button>}
    <p className="seats-notice" role="status" aria-live="polite" data-kind={told?.kind} title={told?.text}>
      {told?.kind === 'ok' && <CheckCircle size={16} aria-hidden="true" />}{told && <span>{told.text}</span>}</p>
    {routing && <>
      <span className="seats-age" data-catalog-at title={catalogs.map(({ shortLabel, at }) => `${shortLabel} ${ageText(at)}`).join(' · ')}>
        {t('模型列表 {age}', { age: ageText(latest) })}
      </span>
      <button type="button" className="seats-btn is-icon" data-refresh disabled={refreshing === 'manual'} aria-busy={refreshing === 'manual'}
        title={t('刷新模型列表')} aria-label={t('刷新模型列表')} onClick={() => { void refresh(); }}>
        <ArrowsClockwise size={16} className={refreshing === 'manual' ? 'loading-spinner' : undefined} aria-hidden="true" />
      </button>
    </>}
    {routing && nowOpen && <ConversationChoices state={state} />}
  </div>;
}

function ConversationChoices({ state }: DialogPart) {
  const { whole: info } = state.source, label = (model: string) => modelLabel(info.catalog, model);
  const { nowBox, setNowOpen, nowButton } = state.panels;
  const { terminalId } = state.props;
  const seatTags = info.current && namedRoles(info).filter(role => role.enabled !== false).map(role => {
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
    {seatTags && <div className="seats-menu-list"><div className="seats-nows">{seatTags}</div></div>}
    {!seatTags && <span>{terminalId ? t('这个终端还没有运行中的对话') : t('没有选定终端')}</span>}
  </div>;
}

function DialogStrip({ state }: DialogPart) {
  const { moved, label, seatName, info } = state.source;
  const { scope, saving, slow, refusal, discardShown, setDiscarding, teamError, outdated, clash, reload, discard,
    asks, memoryUnsaved, dirty, blocked, saveAndClose, batch, config, leadMoves, researcherMoves, wasSplit } = state.draft;
  const problem = state.source.notice?.kind === 'error' ? state.source.notice.text : outdated ? changedText(info, scope) : null;
  const { keepButton } = state.panels, { quit } = state;
  const english = currentLanguage() === 'en';
  const refused = refusal && `${refusal.seat ? seatName(refusal.seat) + roleColon() : ''}${routingError(refusal)}`;
  const movedText = moved.map(({ seat, from, to }) =>
    `${seatName(seat)}${roleColon()}${label(from)} → ${label(to)}`).join(english ? '; ' : '；');
  return (
    <section className="seats-strip" aria-label={t('团队与模型')} inert={state.covered || undefined}>
      {scope === 'project' && info.routing.notice === 'file-deleted' && <p role="status">{t('路由文件已删除。')}</p>}
      {scope === 'project' && info.routing.state === 'rejected' && <div className="seats-banner">
        <span>{t('已保留当前配置')}{info.routing.error && <> · {routingError(info.routing.error)}</>}</span>
        {(info.routing.actions.length > 0 || info.routing.raw !== undefined) &&
          <button type="button" className="seats-btn" onClick={state.review.open}>{t('查看文件')}</button>}
      </div>}
      {clash && <div className="seats-banner is-warn" role="alert" data-clash><Warning size={16} aria-hidden="true" />
        <span>{t('你和别处同时改了：{names}。其他角色的改动已能并到一起，这几个用哪边的？', { names: clash.names })}</span>
        <button type="button" className="seats-btn" data-clash-mine onClick={() => clash.settle('mine')}>{t('保留我的')}</button>
        <button type="button" className="seats-btn" data-clash-theirs onClick={() => clash.settle('theirs')}>{t('用别处的')}</button></div>}
      {teamError && <div className="seats-banner is-bad" role="alert">{routingError(teamError)}</div>}
      {researcherMoves && <LeadStop projectId={state.props.projectId} lead={RESEARCHER} name={t('研究员')} />}
      {leadMoves && <LeadStop projectId={state.props.projectId} lead={info.lead} name={wasSplit ? t('工程经理') : undefined} />}
      <PaneSwitches state={state} />
      {moved.length > 0 && <div className="seats-banner" role="status" data-moved><CheckCircle size={16} aria-hidden="true" />
        <span>{t('默认已更新为 {changes}', { changes: movedText })}</span></div>}
      {refused && <div className="seats-banner is-bad" role="alert"><Prohibit size={16} aria-hidden="true" /><span>{refused}</span></div>}
      {discardShown && <div className="seats-banner is-warn" role="alertdialog" aria-label={t(slow ? '保存还没有结果' : '有改动还没保存')}
        aria-describedby="seats-discard-words"><Warning size={16} aria-hidden="true" />
        <span id="seats-discard-words">{(!slow || asks || quit.shown) && t(quit.shown || slow || memoryUnsaved ? '关闭会丢掉未保存的修改。' : '有改动还没保存，要保存后再关闭吗？')}
          {!slow && memoryUnsaved && t('团队记忆里写到一半的内容，请先到「团队记忆」里保存。')}
          {slow && t('这次改动可能还没存上，结果出来后会另行提示。')}
          {quit.shown && quit.lost && <b className="seats-lost">{quit.lost}</b>}</span>
        {!quit.shown && !slow && !memoryUnsaved && <button type="button" className="seats-btn" data-save-close disabled={dirty && blocked} onClick={saveAndClose}>{t('保存并关闭')}</button>}
        <button type="button" className="seats-btn" data-discard onClick={quit.shown ? quit.discard : discard}>{quit.shown ? quit.discardWord : t(slow ? '直接关闭' : '放弃修改')}</button>
        <button ref={keepButton} type="button" className="seats-btn" data-keep onClick={() => setDiscarding(false)}>{t(slow && !quit.shown ? '继续等' : '继续编辑')}</button></div>}
      {batch?.reset && <div className="seats-banner" role="status" data-reset-notice><span>{t('草稿已恢复默认设置')}</span>
        <button type="button" className="seats-btn" data-reset-undo onClick={state.roles.undo}>
          <ArrowCounterClockwise size={16} aria-hidden="true" />{t('撤回恢复默认')}</button></div>}
      {batch && !batch.reset && <BatchNotice batch={batch} losses={undoLosses(config, batch)} undo={state.roles.undo} />}
      {problem && <div className="seats-banner is-bad"><Warning size={16} aria-hidden="true" /><span className="seats-notice" role="alert" data-kind="error">{problem}</span>
        {outdated && <button type="button" className="seats-btn" data-reload-routing disabled={saving} onClick={() => { void reload(); }}>{t('重新载入配置')}</button>}</div>}
    </section>
  );
}

function DialogMenu({ state }: DialogPart) {
  const { menu, menuBox, closeMenu, menuKeys } = state.popup, { seatName } = state.source;
  const role = menu && state.draft.roles.find(item => item.id === menu.slot);
  if (!menu || !role) return null;
  const style: CSSProperties = { right: menu.right, top: menu.top, bottom: menu.bottom, maxHeight: menu.maxHeight };
  return <div ref={menuBox} className="seats-menu is-role" role="menu" aria-label={t('{seat}：角色操作', { seat: seatName(menu.slot) })} style={style} onKeyDown={menuKeys}>
    <MenuHeader title={seatName(menu.slot)} close={closeMenu} />
    <RoleActions state={state} role={role} library={state.tab === 'library'} />
  </div>;
}

// The team or the library, with the right column: the role editor over either, else the details of what the team shows.
function DialogWork({ state }: DialogPart) {
  const { tab, roles, draft } = state, { editor } = roles;
  return <div className="seats-work">
    {tab === 'library' ? <RoleLibrary state={state} /> : <TeamRoster state={state} />}
    {editor ? <RoleEditor key={JSON.stringify([editor.id, !!editor.existing])} {...editor} roles={draft.roles} taken={roles.taken}
      listNotes={adapters().map(({ manifest: { id } }) => <ListNote key={id} state={state} family={id} />)}
      catalog={state.source.catalog} models={draft.working} close={roles.close} save={roles.save}
      quit={state.quit.shown ? state.quit : undefined} onDirty={state.quit.setEditorDirty} />
      : tab === 'team' && <div className="seats-role-editor-body seats-column"><DetailsColumn state={state} /></div>}
  </div>;
}

export function SeatsDialog(props: SeatsDialogProps) {
  const state = useDialogState(props), { review, selection, tab, draft } = state;
  const { catalog, label, info } = state.source, { dialog, nowOpen, close } = state.panels, { editor } = state.roles, { ghost, ghostBox, pointer } = state.drag;
  const covered = state.popup.menu || nowOpen || editor || selection.asking, picked = draft.enabled.filter(role => selection.ids.includes(role.id));
  // A file to confirm waits behind an open role editor, whose text would be lost with it.
  const reviewing = review.visible && !editor;
  return createPortal(
    <div className="seats-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !covered && !review.busy) close(); }}>
      <div ref={dialog} className="seats-dialog" role="dialog" aria-modal="true" aria-labelledby="seats-title" tabIndex={-1} onKeyDown={state.keys}>
        <div className="seats-dialog-content" inert={selection.asking || undefined}>
        <DialogHeader state={state} />
        <div className="seats-body">
          <DialogStrip state={state} />
          {reviewing ? <RoutingReview source={info.routing} roles={info.roles} busy={review.busy} refreshed={review.refreshed} act={review.act}
            close={info.routing.state === 'rejected' ? review.close : undefined} rawOpen={review.raw} toggleRaw={review.toggle} /> : tab !== 'memory' && <DialogWork state={state} />}
          {props.projectId && <TeamMemoryTab key={props.projectId} projectId={props.projectId} shown={tab === 'memory' && !review.visible}
            conductor={!!state.source.info.conductor} seatName={state.source.seatName} onCount={state.setMemoryCount} onUnsaved={state.setMemoryUnsaved} />}
        </div>
        <DialogFoot state={state} />
        {!review.visible && <DialogMenu state={state} />}
        {ghost && <span ref={ghostBox} className="seats-ghost" style={{ transform: ghostAt(pointer.current) }} data-family={modelRow(catalog, ghost)?.family}>
          <i className="seats-mk" data-family={modelRow(catalog, ghost)?.family ?? agentOfModel(ghost)} />{label(ghost)}
        </span>}
        </div>
        {selection.asking && <BatchRemove roles={picked} team={draft.team} projectId={props.projectId && (draft.scope === 'project' || !state.source.whole.config) ? props.projectId : undefined}
          cancel={selection.cancel} remove={() => { state.roles.removeMany(picked); selection.toggle(); }} />}
      </div>
    </div>, document.body);
}
