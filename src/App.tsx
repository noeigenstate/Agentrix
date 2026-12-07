import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Terminal } from '@xterm/xterm';
import { SquaresFour, FolderSimplePlus, MagnifyingGlass, X, Minus, Square, ListChecks, CheckCircle, Info, Circle, CirclesFour } from '@phosphor-icons/react';
import type { AgentsState, AppUpdateState, Project, ProjectLocation, Result, RolePermissionsNotice, Settings, SSHAuthPrompt, TitlebarView, Workspace } from './shared/types';
import { ProjectSwitchHud } from './features/workspace/ProjectSwitchHud';
import { ProjectExplorer } from './features/files/ProjectExplorer';
import { AgentTabScope } from './features/agents/AgentCalls';
import { SeatsHost } from './features/agents/ActivityPane';
import { AgentSidebar } from './features/agents/AgentSidebar';
import { observeWorkerMenus } from './features/agents/worker-menu-screen';
import { AddProjectDialog } from './features/workspace/AddProjectDialog';
import { SSHAuthDialog } from './features/ssh/SSHAuthDialog';
import { useProjectReorder } from './features/workspace/useProjectReorder';
import { pruneSplits } from './features/agents/subagent-splits';
import { pruneReadingCli } from './features/terminal/terminal-popup';
import { showTerminal } from './features/reading/reading-mode';
import { useProjectFocusMotion } from './features/workspace/useProjectFocusMotion';
import { useWorkspaceAppearance } from './features/workspace/useWorkspaceAppearance';
import { VoiceOverlay } from './features/voice/VoiceButton';
import { applyLanguage, t } from './shared/i18n';
import { cliNames } from './shared/cli-names';
import { isMac, isWindows } from './shared/platform';
import { applyShortcuts, shortcut, type ShortcutAction } from './features/shortcuts/shortcuts';
import { gridColumns, gridNeighbor } from './features/workspace/grid-navigation';
import { quickDictation } from './features/voice/voice-input';
import { UsageGuide } from './features/guide/UsageGuide';
import { GuideTour } from './features/guide/GuideTour';
import { AppMenu } from './features/titlebar/AppMenu';
import { NAV_ICON_SIZE, useNativeTitlebarStyle } from './features/titlebar/native-style';
import { IconButton } from './shared/IconButton';
import { showPopup, usePopup } from './features/files/file-popup';
import { ProjectCard } from './features/workspace/ProjectPanel';
import { keepUnchanged } from './shared/keep-unchanged';
import { SettingsDialog } from './features/settings/SettingsDialog';
import { useDecisions, type Decision } from './features/home/decisions';
import { handleAppShortcut, handleMenuCommand, handleTitlebarNavigate } from './app-commands';
import { openDecisionTerminal } from './open-decision';
import { decisionTitle, kindLabel } from './features/home/DecisionCard';
const FilePreview = lazy(() => import('./features/files/FilePreview').then(module => ({ default: module.FilePreview })));
const FilePopup = lazy(() => import('./features/files/FilePopup').then(module => ({ default: module.FilePopup })));
const GitDiffView = lazy(() => import('./features/git/GitDiffView').then(module => ({ default: module.GitDiffView })));

const api = window.agentrix;
if (typeof api?.onWorkerScreen === 'function') observeWorkerMenus(api, (cols, rows) => new Terminal({
  cols, rows, scrollback: 0, ...(isWindows && { windowsPty: { backend: 'conpty', buildNumber: 21376 } }),
}));

// A terminal added by shortcut appears after the next state update; focus it once its input exists.
function focusTerminalWhenReady(id: string, tries = 60) {
  const input = document.querySelector<HTMLElement>(`[data-terminal-id="${CSS.escape(id)}"] .xterm-helper-textarea`);
  if (input?.getClientRects().length) input.focus(); else if (tries > 0) requestAnimationFrame(() => focusTerminalWhenReady(id, tries - 1));
}

// A reading view hides xterm's input. Check each focus attempt before falling back.
function focusOverviewProject(id: string) {
  const panel = document.querySelector<HTMLElement>(`[data-project-id="${CSS.escape(id)}"]`);
  if (!panel) return;
  for (const target of [...panel.querySelectorAll<HTMLElement>('.reading-composer textarea'), ...panel.querySelectorAll<HTMLElement>('.xterm-helper-textarea'), panel]) {
    if (!target.getClientRects().length) continue;
    target.focus({ preventScroll: true });
    if (document.activeElement === target) break;
  }
  panel.scrollIntoView({ block: 'nearest' });
}

const NO_PROJECTS: Project[] = [];

export function App() {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [displayedRoleNotice, setDisplayedRoleNotice] = useState<RolePermissionsNotice | false | null>(null);
  const roleNotice = displayedRoleNotice ?? workspace?.rolePermissionsNotice;
  const acknowledgeRoleNotice = useCallback(() => {
    if (!roleNotice) return;
    setDisplayedRoleNotice(roleNotice);
    api.acknowledgeRolePermissionsNotice?.(roleNotice.terminalId);
  }, [roleNotice]);
  // The notice its project's card shows, one object while it stays the same: a card whose props did not change skips its render.
  const cardNotice = useMemo(() => roleNotice ? {
    ...roleNotice, onShown: displayedRoleNotice ? undefined : acknowledgeRoleNotice,
    dismiss: () => { if (!displayedRoleNotice) acknowledgeRoleNotice(); setDisplayedRoleNotice(false); },
  } : undefined, [roleNotice, displayedRoleNotice, acknowledgeRoleNotice]);
  useWorkspaceAppearance(workspace);
  const [agents, setAgents] = useState<AgentsState | null>(null);
  // Native full screen (F11, ⌃⌘F or an expanded project): the title bar auto-hides there.
  const [fullScreen, setFullScreen] = useState(false);
  const [agentsDismissed, setAgentsDismissed] = useState(false);
  const [settingsSection, setSettingsSection] = useState('appearance'), [settingsFocus, setSettingsFocus] = useState(false);
  const [updates, setUpdates] = useState<AppUpdateState | null>(null);
  const [query, setQuery] = useState('');
  // With only a few projects the search box is a single icon; Ctrl+K or a click opens it.
  const [searchOpen, setSearchOpen] = useState(false);
  useEffect(() => { if (searchOpen) queryInput.current?.focus(); }, [searchOpen]);
  const { root: focusMotionRoot, focusedId, focus: setFocusedId } = useProjectFocusMotion(workspace?.settings.focusAnimation || 'smooth');
  const [settingsOpen, setSettingsOpen] = useState(false);
  // The usage guide: welcome page on first use, "what's new" after an update, or opened from settings.
  // tour: the tutorial in the window itself, a bubble at each place to act.
  const [guide, setGuide] = useState<'tour' | 'keys' | 'news' | null>(null);
  const tourWithAdd = useRef(false);
  const startTour = () => { tourWithAdd.current = !workspace?.projects.length; setGuide('tour'); };
  const guideShown = useRef(false);
  useEffect(() => {
    if (!workspace?.guide || guideShown.current) return;
    guideShown.current = true; if (workspace.settings.guideVersion) setGuide('news'); else startTour();
  }, [workspace?.guide, workspace?.settings.guideVersion]);
  const [error, setError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [sshAuth, setSSHAuth] = useState<SSHAuthPrompt[]>([]);
  const [expandedByProject, setExpandedByProject] = useState<Record<string, string[]>>({});
  // diff: the file is shown as its Git changes (from the Git sidebar) instead of its contents.
  const [previewFile, setPreviewFile] = useState<{ projectId: string; path: string; diff?: 'worktree' | 'staged' | 'untracked' } | null>(null);
  const [changeRevision, setChangeRevision] = useState(0);
  const editorGuard = useRef<(() => Promise<boolean>) | null>(null);
  const navigationGuard = useRef<Promise<boolean> | null>(null);
  const registerEditorGuard = useCallback((guard: (() => Promise<boolean>) | null) => { editorGuard.current = guard; }, []);
  const allowNavigation = useCallback(() => {
    if (navigationGuard.current) return navigationGuard.current;
    const promise = Promise.resolve(editorGuard.current?.() ?? true).finally(() => { navigationGuard.current = null; });
    navigationGuard.current = promise; return promise;
  }, []);
  const queryInput = useRef<HTMLInputElement>(null);
  const errorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportError = useCallback((message: string) => {
    setError(message);
    if (errorTimer.current) clearTimeout(errorTimer.current);
    errorTimer.current = setTimeout(() => setError(null), 10000);
  }, []);
  const perform = useCallback(async <T,>(promise: Promise<Result<T>>) => {
    try { const result = await promise; if (!result.ok) { reportError(result.error); return; } return result.value; }
    catch (err) { reportError(String(err)); }
  }, [reportError]);
  const reorder = useProjectReorder(!focusedId && !addOpen && !settingsOpen && !sshAuth.length && (workspace?.projects.length || 0) > 1, query,
    workspace?.projects.map(project => project.id) || [], ids => perform(api.reorderProjects(ids)));
  const focusProject = useCallback(async (id: string) => {
    if (!await allowNavigation()) return false;
    setPreviewFile(null);
    setFocusedId(id);
    perform(api.acknowledge(id));
    return true;
  }, [perform, setFocusedId, allowNavigation]);
  const returnToGrid = useCallback(async () => { if (!await allowNavigation()) return; setFocusedId(null); setPreviewFile(null); }, [setFocusedId, allowNavigation]);
  // The Agent tab's group chat and @ ask for the room: the file or change preview closes, after the unsaved-edits question.
  const showRoom = useCallback(async () => { if (!await allowNavigation()) return false; setPreviewFile(null); return true; }, [allowNavigation]);
  const showProjectLocation = useCallback(async (id: string, result: ProjectLocation | undefined) => {
    if (!result || result.kind === 'external' || !await focusProject(id)) return;
    if (result.kind === 'file') {
      setPreviewFile({ projectId: id, path: result.path });
      return;
    }
    const parts = result.path.split('/').filter(Boolean);
    const directories = ['', ...parts.map((_, index) => parts.slice(0, index + 1).join('/'))];
    setExpandedByProject(value => ({ ...value, [id]: [...new Set([...(value[id] || []), ...directories])] }));
  }, [focusProject]);
  const openTerminalLink = useCallback(async (id: string, target: string) => {
    await showProjectLocation(id, await perform(api.openLink(id, target)));
  }, [perform, showProjectLocation]);
  // A file or folder named in a terminal or a conversation opens in a popup over what is on screen: only a project's
  // header or a shortcut opens its page. With that page already open, a folder is shown in its file list instead.
  const openLinkInPopup = useCallback(async (id: string, target: string) => {
    const result = await perform(api.openLink(id, target));
    if (result?.kind === 'directory' && focusedId === id) await showProjectLocation(id, result);
    else if (result && result.kind !== 'external') showPopup({ kind: result.kind === 'file' ? 'file' : 'folder', projectId: id, path: result.path });
  }, [perform, showProjectLocation, focusedId]);
  const popup = usePopup();
  const revealProject = useCallback(async (id: string) => {
    await showProjectLocation(id, await perform(api.revealProject(id)));
  }, [perform, showProjectLocation]);

  useEffect(() => {
    if (!workspace) return;
    const live = workspace.projects.flatMap(project => project.terminals)
      .filter(terminal => terminal.sessionId && terminal.status !== 'exited');
    pruneReadingCli(new Set(live.map(terminal => JSON.stringify([terminal.id, terminal.sessionId]))));
    pruneSplits(new Set(workspace.projects.flatMap(project => project.terminals.map(terminal => terminal.id))));
  }, [workspace]);

  // Project order for next/previous (set each render), and the current card even if focus fails.
  const navigation = useRef<string[]>([]);
  const lastProject = useRef<string | null>(null);
  const [projectSwitch, setProjectSwitch] = useState<{ id: string; sequence: number } | null>(null);
  const switchSequence = useRef(0);
  const switchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showProjectSwitch = useCallback((id: string) => {
    lastProject.current = id;
    setProjectSwitch({ id, sequence: ++switchSequence.current });
    if (switchTimer.current) clearTimeout(switchTimer.current);
    switchTimer.current = setTimeout(() => { setProjectSwitch(null); switchTimer.current = null; }, 1200);
  }, []);
  useEffect(() => () => { if (switchTimer.current) clearTimeout(switchTimer.current); }, []);
  useEffect(() => {
    const remember = (event: FocusEvent) => { const id = (event.target as Element | null)?.closest?.<HTMLElement>('[data-project-id]')?.dataset.projectId; if (id) lastProject.current = id; };
    document.addEventListener('focusin', remember);
    return () => document.removeEventListener('focusin', remember);
  }, []);
  const focusProjectRef = useRef(focusProject); focusProjectRef.current = focusProject;
  useEffect(() => {
    if (!api) return;
    let live = true, pushed = false;
    const offState = api.onState(state => { pushed = true; setWorkspace(previous => keepUnchanged(previous, state)); });
    const offFocus = api.onFocusProject(id => focusProjectRef.current(id));
    const offError = api.onError(reportError);
    const offUpdates = api.onUpdateState(setUpdates);
    const offAgents = api.onAgents(setAgents);
    const offFullScreen = api.onFullScreen(setFullScreen);
    perform(api.isFullScreen()).then(value => { if (typeof value === 'boolean') setFullScreen(value); });
    const offAuth = api.onSSHAuth(setSSHAuth);
    const offEditor = api.onEditorClose(id => { void allowNavigation().then(accepted => api.editorCloseResult(id, accepted), () => api.editorCloseResult(id, false)); });
    perform(api.getSSHAuth()).then(requests => { if (requests) setSSHAuth(requests); });
    perform(api.getAgents()).then(state => { if (state) setAgents(state); });
    perform(api.getUpdateState()).then(state => { if (state) setUpdates(state); });
    perform(api.getState()).then(state => { if (live && !pushed && state) setWorkspace(state); });
    return () => {
      live = false;
      offState(); offFocus(); offError(); offUpdates(); offAgents(); offFullScreen(); offAuth(); offEditor();
      if (errorTimer.current) clearTimeout(errorTimer.current);
    };
  }, [perform, reportError, allowNavigation]);
  // A card that sends the owner to a settings page (the launcher's incomplete Claude Code) asks with this event.
  useEffect(() => {
    const open = (event: Event) => { const { section, focus } = (event as CustomEvent<{ section: string; focus?: boolean }>).detail; setSettingsSection(section); setSettingsFocus(!!focus); setSettingsOpen(true); };
    window.addEventListener('agentrix:open-settings', open);
    return () => window.removeEventListener('agentrix:open-settings', open);
  }, []);
  const orphanedFocus = useRef<string | null>(null);
  useEffect(() => {
    if (!focusedId || !workspace || workspace.projects.some(p => p.id === focusedId)) { orphanedFocus.current = null; return; }
    if (orphanedFocus.current === focusedId) return;
    orphanedFocus.current = focusedId;
    void returnToGrid();
  }, [workspace, focusedId, returnToGrid]);
  const currentProject = useCallback(() => focusedId || lastProject.current || document.activeElement?.closest<HTMLElement>('[data-project-id]')?.dataset.projectId, [focusedId]);
  // What a shortcut does; the app menu's commands of the same name run it too.
  const runAction = useCallback((action: ShortcutAction) => {
    if (action === 'search' && !focusedId) { setSearchOpen(true); requestAnimationFrame(() => queryInput.current?.focus()); }
    else if (action === 'addProject') setAddOpen(true);
    else if (action === 'voice') void quickDictation(reportError);
    else if (action === 'overview') void returnToGrid();
    else if (action === 'settings') setSettingsOpen(true);
    else if (action === 'newTerminal') {
      // A new split in the current project, ready to type in.
      const id = currentProject();
      if (!id) { reportError(t('先点一下要分屏的项目，再按 {key}。', { key: shortcut('newTerminal') })); return; }
      void (async () => {
        if (!focusedId && !await focusProject(id)) return;
        const terminal = await perform(api.addTerminal(id));
        if (terminal) focusTerminalWhenReady(terminal);
      })();
    }
    else if (action === 'removeProject') {
      const id = currentProject();
      if (!id) { reportError(t('先点一下要移除的项目，再按 {key}。', { key: shortcut('removeProject') })); return; }
      void perform(api.removeProject(id, true));
    }
    else if (action === 'maximize') { if (focusedId) void returnToGrid(); else { const id = currentProject(); if (id) void focusProject(id); } }
    else if (action === 'fullscreen') api.toggleFullScreen();
    else if (action === 'nextProject' || action === 'previousProject' || action === 'projectAbove' || action === 'projectBelow') {
      // The project beside this one where the cards sit in the grid (Ctrl+Shift with an arrow by default).
      const direction = ({ nextProject: 'right', previousProject: 'left', projectAbove: 'up', projectBelow: 'down' } as const)[action];
      const next = gridNeighbor(navigation.current, currentProject(), direction);
      if (!next) return;
      // Expanded: preserve the editor guard. Overview: focus the card without expanding it.
      if (focusedId) void focusProject(next).then(accepted => {
        if (!accepted) return;
        showProjectSwitch(next);
        requestAnimationFrame(() => {
          if (lastProject.current === next) document.querySelector<HTMLElement>(`[data-project-id="${CSS.escape(next)}"]`)?.scrollIntoView({ block: 'nearest' });
        });
      });
      else { focusOverviewProject(next); showProjectSwitch(next); }
    }
  }, [focusedId, currentProject, returnToGrid, focusProject, perform, reportError, showProjectSwitch]);
  useEffect(() => {
    // App shortcuts (configurable in settings). In text boxes and the editor, standard editing keys such as
    // Ctrl+A keep their meaning; in terminals and elsewhere the shortcut wins, before xterm sees the key.
    // Modal dialogs (including recording a new shortcut) block everywhere; terminal popups keep their own keys.
    const handler = (event: KeyboardEvent) => handleAppShortcut(document, event, runAction);
    document.addEventListener('keydown', handler, true);
    return () => document.removeEventListener('keydown', handler, true);
  }, [runAction]);

  // Decisions across every project, for a notice when one arrives.
  const { decisions } = useDecisions(workspace?.projects ?? NO_PROJECTS);
  // The title bar's two pages: 总览, the grid of every project, and 工作台, one project expanded. The native title bar
  // still calls the overview 'decisions': the IPC keeps that value until the main process renames it.
  const page: TitlebarView = focusedId ? 'workspace' : 'decisions';
  // 工作台 from the overview expands the project last expanded, or the first one; with no project the overview stays.
  const lastFocused = useRef<string | null>(null);
  useEffect(() => { if (focusedId) lastFocused.current = focusedId; }, [focusedId]);
  const openWorkbench = useCallback(() => {
    const ids = workspace?.projects.map(project => project.id) ?? [];
    const id = ids.find(known => known === lastFocused.current) ?? ids[0];
    if (!focusedId && id) void focusProject(id);
  }, [workspace?.projects, focusedId, focusProject]);
  const installUpdate = useCallback(() => { perform(api.installUpdate()); }, [perform]);

  // The main process hands a sub-agent's intervention to the planner's terminal through this window, for the app's whole life.
  // The macOS menu bar's Agentrix menu: what it sends back runs here, as the matching shortcut would.
  useEffect(() => {
    if (!isMac || !api) return;
    return api.onMenuCommand(command => handleMenuCommand(document, command, runAction, installUpdate));
  }, [installUpdate, runAction]);
  // macOS's native title-bar buttons (总览 / 工作台) show the page from here and ask for a page through the same state. No count: no page lists decisions.
  const nativeTitlebar = !!workspace?.nativeTitlebar;
  const titlebarStyle = useNativeTitlebarStyle(nativeTitlebar, workspace?.uiZoom);
  const sentStyle = useRef(titlebarStyle);
  useEffect(() => {
    if (!nativeTitlebar) return;
    const style = titlebarStyle !== sentStyle.current && titlebarStyle;
    sentStyle.current = titlebarStyle;
    api.setTitlebarState({ view: page, decisions: 0, ...(style && { style }) });
  }, [nativeTitlebar, page, titlebarStyle]);
  useEffect(() => {
    if (!nativeTitlebar) return;
    const show = (target: TitlebarView) => { if (target === 'workspace') openWorkbench(); else void returnToGrid(); };
    return api.onTitlebarNavigate(target => handleTitlebarNavigate(document, target, show));
  }, [nativeTitlebar, openWorkbench, returnToGrid]);
  const seenDecisions = useRef<Set<string> | null>(null);
  // The decision the last notice named: a click on the notice opens it where it is answered.
  const noticed = useRef<Decision | null>(null);
  useEffect(() => {
    const ids = new Set(decisions.map(decision => decision.id));
    // What was waiting when the window opened already lights its card; only new arrivals are announced (never to a focused window).
    if (seenDecisions.current) for (const decision of decisions) {
      // Work handed in is announced by the round's own completion notice; announcing it again would ring twice.
      if (decision.kind === 'review' || seenDecisions.current.has(decision.id)) continue;
      noticed.current = decision;
      void api?.notifyDecision(decision.projectId, decisionTitle(decision), kindLabel(decision.kind));
    }
    if (workspace) seenDecisions.current = ids;
  }, [decisions, workspace]);
  useEffect(() => api?.onDecisionShow(() => {
    const decision = noticed.current;
    if (decision) openDecisionTerminal(decision, focusProject, showTerminal, focusTerminalWhenReady, callback => requestAnimationFrame(callback));
  }), [focusProject]);

  if (!api) return <div className="startup-message"><SquaresFour size={38} /><h1>{t('Agentrix 是桌面应用')}</h1><p>{t('请在项目目录运行 npm start，或双击打包后的应用。')}</p></div>;
  if (!workspace) return <div className="startup-message"><SquaresFour size={34} /><p>{error || t('正在打开工作区…')}</p></div>;
  const { projects, settings } = workspace;
  // Set before the children render, so every t() in this render uses the chosen language.
  applyLanguage(settings.language);
  applyShortcuts(settings.shortcuts);
  const projectRecords = new Map(projects.map(project => [project.id, project]));
  const orderedProjects = reorder.order ? reorder.order.flatMap(id => projectRecords.get(id) || []) : projects;
  const normalizedQuery = query.toLowerCase();
  const visible = normalizedQuery ? projects.filter(p => `${p.name} ${p.path} ${p.ssh?.host || ''}`.toLowerCase().includes(normalizedQuery)) : projects;
  const visibleIds = new Set(visible.map(p => p.id));
  const columns = gridColumns(visible.length);
  const rows = Math.max(1, Math.ceil(visible.length / columns));
  const focus = projects.find(p => p.id === focusedId);
  navigation.current = (focusedId ? orderedProjects : orderedProjects.filter(project => visibleIds.has(project.id))).map(project => project.id);
  const switchProject = projectSwitch && projectRecords.get(projectSwitch.id);
  const switchPosition = projectSwitch ? navigation.current.indexOf(projectSwitch.id) + 1 : 0;
  const setPreference = (patch: Partial<Settings>) => { perform(api.settings(patch)); };
  const closeGuide = () => { setGuide(null); if (settings.guideVersion !== workspace.version) setPreference({ guideVersion: workspace.version }); };

  const searchShown = !focusedId && (searchOpen || !!query);
  // macOS full screen has no title bar of its own (the system menu bar slides over the page's top edge, so a bar that hid there would only flash); the search box brings it back, in flow.
  const bareTitlebar = isMac && fullScreen && !searchShown;
  const autoHideTitlebar = fullScreen && !isMac && workspace.autoHideTitlebar;
  return <div ref={focusMotionRoot} className={`app-shell ${focusedId ? 'focus-mode' : ''} ${fullScreen ? 'is-fullscreen' : ''} ${autoHideTitlebar ? 'titlebar-auto' : ''} ${bareTitlebar ? 'titlebar-bare' : ''}`} style={{ '--terminal-font-size': `${settings.fontSize}px` } as CSSProperties}>
    {autoHideTitlebar && <div className="titlebar-reveal" aria-hidden="true" />}
    {!bareTitlebar && <div className="titlebar">
      {!isMac && <AppMenu fullScreen={fullScreen} canReturn={!!focusedId} updateReady={updates?.status === 'ready'}
        onAddProject={() => setAddOpen(true)} onReturn={returnToGrid} onFullScreen={() => api.toggleFullScreen()} onSettings={() => setSettingsOpen(true)} onInstallUpdate={installUpdate} />}
      {!nativeTitlebar && <nav className="home-nav" aria-label={t('页面')}>
        <button type="button" aria-current={focusedId ? undefined : 'page'} aria-label={t('返回总览')} title={t('返回总览 · {key}', { key: shortcut('overview') })} onClick={() => void returnToGrid()}><SquaresFour size={NAV_ICON_SIZE} />{t('总览')}</button>
        <button type="button" aria-current={focusedId ? 'page' : undefined} onClick={openWorkbench}><CirclesFour size={NAV_ICON_SIZE} />{t('工作台')}</button>
      </nav>}
      <div className="titlebar-space" />
      <div className="titlebar-tools">
        {/* Search opens from its shortcut (Ctrl+Shift+F by default, configurable) and shows while in use. Settings and adding a project are in
            the app menu; with a project open, the activity pane's toggle sits here, where the pane is also hidden below 1001px (workspace.css). */}
        {searchShown && <div className="search-input"><MagnifyingGlass size={15} /><input ref={queryInput} placeholder={t('搜索项目或路径…')} aria-label={t('搜索项目')} value={query} onChange={e => setQuery(e.target.value)} onBlur={() => { if (!query) setSearchOpen(false); }} onKeyDown={event => { if (event.key === 'Escape') { setQuery(''); setSearchOpen(false); } }} />{query ? <IconButton label={t('清除搜索')} onClick={() => setQuery('')}><X size={13} /></IconButton> : <kbd>{shortcut('search')}</kbd>}</div>}
        {focus && !previewFile && <IconButton label={settings.activityPane ? t('隐藏活动栏') : t('显示活动栏：用量与模型路由')} className={`activity-toggle ${settings.activityPane ? 'is-active' : ''}`} onClick={() => setPreference({ activityPane: !settings.activityPane })}><ListChecks size={16} /></IconButton>}
      </div>
      <div className="window-actions"><IconButton label={t('最小化')} onClick={() => api.minimize()}><Minus size={14} /></IconButton><IconButton label={t('最大化或还原')} onClick={() => api.maximize()}><Square size={11} /></IconButton><IconButton label={t('关闭窗口')} className="window-close" onClick={() => api.close()}><X size={14} /></IconButton></div>
    </div>}
    <div className="workspace-layout">
      {focus && <AgentTabScope.Provider value={focus.id}><AgentSidebar project={focus} previewOpen={previewFile?.projectId === focus.id} onShowRoom={showRoom}>
        {agent => <ProjectExplorer key={focus.id} project={focus} agentPanel={agent.panel} agentRunning={agent.running} agentBackground={agent.background}
        hideNoise={settings.hideTreeNoise} onHideNoiseChange={hideTreeNoise => setPreference({ hideTreeNoise })}
        onFilesRemoved={paths => setPreviewFile(current => current?.projectId === focus.id && paths.some(path => current.path === path || current.path.startsWith(path + '/')) ? null : current)}
        onPathRenamed={(oldPath, newPath) => setPreviewFile(current => current?.projectId === focus.id && (current.path === oldPath || current.path.startsWith(oldPath + '/')) ? { projectId: focus.id, path: newPath + current.path.slice(oldPath.length) } : current)}
        expandedPaths={expandedByProject[focus.id] ?? ['']} selectedFile={previewFile?.projectId === focus.id ? previewFile.path : null} changeRevision={changeRevision}
        onOpenChange={async (path, mode) => { if (previewFile?.projectId === focus.id && previewFile.path === path && previewFile.diff === mode) return; if (await allowNavigation()) setPreviewFile({ projectId: focus.id, path, diff: mode === 'file' ? undefined : mode }); }}
        onExpandedChange={paths => setExpandedByProject(value => ({ ...value, [focus.id]: paths }))}
        onSelectFile={async path => { if (previewFile?.projectId === focus.id && previewFile.path === path && !previewFile.diff) return; if (await allowNavigation()) setPreviewFile({ projectId: focus.id, path }); }} />}</AgentSidebar></AgentTabScope.Provider>}
      <main className="main-workspace">
        <ProjectSwitchHud target={projectSwitch && switchProject && switchPosition > 0 ? { name: switchProject.name, index: orderedProjects.indexOf(switchProject) + 1, position: switchPosition, total: navigation.current.length, sequence: projectSwitch.sequence } : null} />
        {agents && !agents.codex.installed && !agents.claude.installed && !agents.agy.installed && !agentsDismissed && <div className="workspace-warning agents-warning"><Info size={15} /><span>{t('未检测到 {agents}。Agentrix 靠这些命令行工具工作，至少安装一个后才能开始对话。', { agents: cliNames() })}</span><button type="button" className="button secondary small" onClick={() => { setSettingsSection('agents'); setSettingsOpen(true); }}>{t('去安装')}</button><IconButton label={t('关闭提示')} onClick={() => setAgentsDismissed(true)}><X size={14} /></IconButton></div>}
        {workspace.warning && <div className="workspace-warning"><Info size={15} />{t(workspace.warning)}</div>}
        {focusedId && previewFile?.projectId === focusedId && previewFile.diff && <Suspense fallback={null}><GitDiffView key={`${focusedId}:${previewFile.path}:${previewFile.diff}`} projectId={focusedId} filePath={previewFile.path} mode={previewFile.diff} onClose={() => setPreviewFile(null)} onOpenFile={() => setPreviewFile({ projectId: focusedId, path: previewFile.path })} onError={reportError} onChanged={() => setChangeRevision(value => value + 1)} /></Suspense>}
        {focusedId && previewFile?.projectId === focusedId && !previewFile.diff && <Suspense fallback={null}><FilePreview key={`${focusedId}:${previewFile.path}`} projectId={focusedId} filePath={previewFile.path} onClose={async () => { if (await allowNavigation()) setPreviewFile(null); }} autoSave={settings.autoSave} onOpenLink={target => openTerminalLink(focusedId, target)} onError={reportError} registerGuard={registerEditorGuard} /></Suspense>}
        <div className={`grid-area ${!projects.length ? 'empty-area' : ''}`} style={{ visibility: focusedId && previewFile?.projectId === focusedId ? 'hidden' : undefined }}>
          {!projects.length ? <div className="empty-workspace">
            <span className="eyebrow">{t('你的多项目工作台')}</span><h2>{t('每个项目，一张卡片。')}</h2><p>{t('添加项目文件夹，打开就进入它的群聊：总指挥带着你挑的团队干活。')}<br />{t('卡片亮起时，点开看结果，再继续下一轮。')}</p>
            <p className="agents-empty-note">{t('需要已安装 {agents} 中的一个；可在设置的「编码助手」里查看和安装。', { agents: cliNames() })}</p>
            <button className="button primary" onClick={() => setAddOpen(true)}><FolderSimplePlus size={18} />{t('添加第一个项目')}</button>
            <div className="empty-hints"><span><Circle weight="fill" size={7} />{t('白色呼吸光 · 等待查看')}</span><span><CheckCircle weight="fill" size={12} />{t('不发光 · 已查看')}</span></div>
          </div> : <>
            {!focusedId && !visible.length && <div className="no-results"><MagnifyingGlass size={30} weight="light" /><h2>{t('没有找到匹配项目')}</h2><p>{t('试试其他项目名称或目录。')}</p><button className="button secondary small" onClick={() => setQuery('')}>{t('重置搜索')}</button></div>}
            <div className={`agentrix ${reorder.drag ? 'is-reordering' : ''}`} onPointerDown={reorder.onPointerDown} onClickCapture={reorder.onClickCapture} style={{ '--columns': columns, '--rows': rows, display: !focusedId && !visible.length ? 'none' : undefined } as CSSProperties}>
              {orderedProjects.map((project, index) => {
                const hidden = focusedId ? focusedId !== project.id : !visibleIds.has(project.id);
                return <div key={project.id} className={`project-slot ${reorder.drag?.id === project.id ? 'drag-placeholder' : ''}`} data-project-slot={project.id} style={{ display: hidden ? 'none' : undefined }}><ProjectCard project={project} index={index}
                  hidden={hidden} focused={focusedId === project.id && !previewFile} installations={agents}
                  roleNotice={cardNotice?.projectId === project.id ? cardNotice : undefined}
                  navTarget={projectSwitch?.id === project.id ? projectSwitch.sequence : undefined}
                  navPosition={projectSwitch?.id === project.id && switchPosition > 0 ? t('{position} / {total}', { position: switchPosition, total: navigation.current.length }) : undefined}
                  fontSize={settings.fontSize} language={settings.language} shortcuts={settings.shortcuts} activityOpen={settings.activityPane} onFocus={focusProject} onAction={perform} onError={reportError} onOpenLink={openLinkInPopup} onRevealProject={revealProject}
                  dragging={reorder.drag?.id === project.id} /> </div>;
              })}
              {reorder.drag && <div className="reorder-hint" role="status">{t('拖动项目排序 · 松开完成')}<span>{t('Esc 取消')}</span></div>}
            </div>
          </>}
        </div>
      </main>
    </div>
    {popup && <Suspense fallback={null}><FilePopup target={popup} onError={reportError} /></Suspense>}
    <SeatsHost onError={reportError} />
    {error && <div className="notice-toast error-toast" role="alert"><Info size={18} />
      <span>{error}</span>
      <IconButton label={t('关闭提示')} onClick={() => setError(null)}><X size={16} /></IconButton>
    </div>}
    {guide === 'tour' && <GuideTour projects={projects} focusedId={focusedId} withAdd={tourWithAdd.current} onClose={closeGuide} />}
    {guide && guide !== 'tour' && <UsageGuide version={workspace.version} start={guide} onTour={startTour} onClose={closeGuide} />}
    {settingsOpen && <SettingsDialog settings={settings} projects={workspace.projects} projectId={focus?.id} uiZoom={workspace.uiZoom} localShell={workspace.localShell ?? null} agents={agents} onAgents={setAgents} initialSection={settingsSection} focusOnOpen={settingsFocus} updates={updates} onGuide={() => { setSettingsOpen(false); setSettingsSection('appearance'); startTour(); }} onCheckUpdate={() => { perform(api.checkForUpdates()); }} onInstallUpdate={installUpdate} onDownloadPage={() => { perform(api.openDownloadPage()); }} close={() => { setSettingsOpen(false); setSettingsSection('appearance'); setSettingsFocus(false); }} update={setPreference} quit={() => perform(api.quit())} />}
    {addOpen && <AddProjectDialog onClose={() => setAddOpen(false)} onAdded={() => setQuery('')} onError={reportError} />}
    {sshAuth[0] && <SSHAuthDialog key={sshAuth[0].id} request={sshAuth[0]} />}
    <VoiceOverlay />
  </div>;
}
