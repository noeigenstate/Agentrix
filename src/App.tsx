import { Activity, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { flushSync } from 'react-dom';
import { ChatCircleDots, SquaresFour, FolderSimplePlus, MagnifyingGlass, X, Minus, Square, ListChecks, CheckCircle, Info, CirclesFour, WarningCircle } from '@phosphor-icons/react';
import type { AgentsState, AppUpdateState, OwnerQuestion, ProjectLocation, Result, RolePermissionsNotice, Settings, SSHAuthPrompt, TitlebarView, Workspace } from './shared/types';
import { ProjectSwitchHud } from './features/workspace/ProjectSwitchHud';
import { ProjectExplorer, type ProjectLine } from './features/files/ProjectExplorer';
import { AgentTabScope } from './features/agents/AgentCalls';
import { SeatsHost } from './features/agents/ActivityPane';
import { guardDrafts, placeColumn, TEAM_COLUMN } from './features/agents/team-column.ts';
import { followUnsaved, keepDrafts, unsavedOf } from './features/agents/seats-draft.ts';
import { AgentSidebar, OverviewMemberWindow } from './features/agents/AgentSidebar';
import { AddProjectDialog } from './features/workspace/AddProjectDialog';
import { SSHAuthDialog } from './features/ssh/SSHAuthDialog';
import { useProjectReorder } from './features/workspace/useProjectReorder';
import { pruneSplits } from './features/agents/subagent-splits';
import { positionPanes } from './shared/position-panes.ts';
import { answerSeen } from './shared/position-state.ts';
import { projectState } from './shared/project-state.ts';
import { workspaceShown } from './shared/workspace-gone.ts';
import { pick, positionShown, watchPicks } from './features/terminal/position-shown.ts';
import { useProjectFocusMotion } from './features/workspace/useProjectFocusMotion';
import { useWorkspaceAppearance } from './features/workspace/useWorkspaceAppearance';
import { VoiceOverlay } from './features/voice/VoiceButton';
import { applyLanguage, t } from './shared/i18n';
import { cliNames } from './shared/cli-names';
import { isMac } from './shared/platform';
import { paceMarks } from './shared/seen.ts';
import { SystemLoadNotice } from './features/resources/SystemLoadNotice';
import { applyShortcuts, shortcut, type ShortcutAction } from './features/shortcuts/shortcuts';
import { gridColumns, gridNeighbor } from './features/workspace/grid-navigation';
import { followFront, isInFront, roundToSee } from './features/workspace/round-seen.ts';
import { quickDictation } from './features/voice/voice-input';
import { UsageGuide } from './features/guide/UsageGuide';
import { GuideTour } from './features/guide/GuideTour';
import { AppMenu } from './features/titlebar/AppMenu';
import { NAV_ICON_SIZE, useNativeTitlebarStyle } from './features/titlebar/native-style';
import { IconButton } from './shared/IconButton';
import { closePopup, showPopup, usePopup } from './features/files/file-popup';
import { revealInTree } from './features/files/tree-reveal.ts';
import { fileAt, keepSidebars, LAYERS, ofProjects, type OpenFile, type Place } from './features/files/kept-place.ts';
import { ProjectCard } from './features/workspace/ProjectPanel';
import { keepUnchanged } from './shared/keep-unchanged';
import { loadViewsAhead, readyView } from './shared/ready-view';
import { SettingsDialog } from './features/settings/SettingsDialog';
import { useNativeValue } from './features/native-session/native-store.ts';
import { followShown, openRequests, questionsShown, showQuestions } from './features/owner-questions/question-list.ts';
import { keepPlaces } from './features/owner-questions/keep-places.ts';
import { handleAppShortcut, handleMenuCommand, handleTitlebarNavigate } from './app-commands';
import type { EditorGuard } from './features/files/FilePreview';
const FilePreview = readyView(() => import('./features/files/FilePreview'), module => module.FilePreview, { place: 'page', close: view => view.onClose() });
const FilePopup = readyView(() => import('./features/files/FilePopup'), module => module.FilePopup, { place: 'overlay', close: () => closePopup() });
const GitDiffView = readyView(() => import('./features/git/GitDiffView'), module => module.GitDiffView, { place: 'page', close: view => view.onClose() });
const QuestionsPanel = readyView(() => import('./features/owner-questions/QuestionsPanel'), module => module.QuestionsPanel,
  { place: 'overlay', close: () => showQuestions(false) });
// The views' code loads ahead in idle moments this long after the window shows its projects, which has its own work to do first.
const VIEWS_DELAY = 1000;
// Mounted all the time for the screen reader; the same element while no switch is announced.
const NO_SWITCH = <ProjectSwitchHud target={null} />;

const NO_QUESTIONS: readonly OwnerQuestion[] = [];
// Beside the list of questions, an open project has less room for its conversation and the activity pane than a 1024px window leaves them without the list
// (workspace.css): the pane gives way until the list closes.
const CROWDED = '(max-width: 1479px)';
// Where the right column of two positions folds, to open over the conversation, and where the list of questions lies over the window as well (owner-questions.css).
const NARROW = '(width < 1200px)', ONE_OVER = '(max-width: 1000px)';
const followWidth = (listener: () => void) => { window.addEventListener('resize', listener); return () => window.removeEventListener('resize', listener); };
// The title bar's way to the list of questions, with how many wait: it alone hears of a session's requests, so they draw nothing else of the window.
export function QuestionsButton({ questions }: { questions: readonly OwnerQuestion[] }) {
  const shown = useSyncExternalStore(followShown, questionsShown, questionsShown);
  const count = useNativeValue(all => openRequests(all).length) + questions.filter(question => !question.written).length;
  return <button type="button" className="questions-toggle" aria-expanded={shown} aria-controls="owner-questions" onClick={() => showQuestions(!shown)}
    aria-label={count ? t('问题，{count} 个等你回答', { count }) : undefined}>
    <ChatCircleDots size={16} />{t('问题')}{count > 0 && <span className="questions-count">{count}</span>}</button>;
}

// The button of the right column that sets the team: at every width, with a dot while a change waits unseen in the folded column.
function TeamColumnButton({ projectId, open, toggle }: { projectId: string; open: boolean; toggle: () => void }) {
  const unsaved = useSyncExternalStore(followUnsaved, () => unsavedOf(projectId), () => 0), waits = !open && unsaved > 0;
  const label = open ? t('隐藏活动栏') : t('显示活动栏：用量、团队与模型');
  const words = waits ? `${label} · ${unsaved === 1 ? t('1 处改动未保存') : t('{count} 处改动未保存', { count: unsaved })}` : label;
  return <button type="button" className={`icon-button activity-toggle is-team${open ? ' is-active' : ''}`} title={words} aria-label={words} aria-expanded={open} onClick={toggle}>
    <ListChecks size={16} />{waits && <i className="activity-unsaved" aria-hidden="true" />}</button>;
}

const api = window.agentrix;
type NextFrame = (run: () => void) => void;
// A terminal added by shortcut appears after the next state update; focus it once its input exists.
function focusTerminalWhenReady(id: string, later: NextFrame, tries = 60) {
  const input = document.querySelector<HTMLElement>(`[data-terminal-id="${CSS.escape(id)}"] .xterm-helper-textarea`);
  if (input?.getClientRects().length) input.focus(); else if (tries > 0) later(() => focusTerminalWhenReady(id, later, tries - 1));
}
// Which permissions notice is which: main's record has no id, so its terminal and its words tell one from the next.
const noticeKey = (notice: RolePermissionsNotice) => `${notice.terminalId}\n${notice.message}`;
// The notice the window last showed, or false once the owner closed it. It speaks only for that notice: a new one from main shows over it.
type ShownNotice = { key: string; notice: RolePermissionsNotice | false };

// The conversation's message box first, then a terminal's input. Check each focus attempt before falling back.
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

export function App() {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [shownNotice, setShownNotice] = useState<ShownNotice | null>(null);
  // Main's notice is new until the window has shown or closed that same one; the one shown stays after main lets it go.
  const incomingNotice = workspace?.rolePermissionsNotice;
  const freshNotice = incomingNotice && shownNotice?.key !== noticeKey(incomingNotice) ? incomingNotice : null;
  const roleNotice = freshNotice ?? (shownNotice?.notice || undefined);
  const acknowledgeRoleNotice = useCallback(() => {
    if (!freshNotice) return;
    setShownNotice({ key: noticeKey(freshNotice), notice: freshNotice });
    api.acknowledgeRolePermissionsNotice?.(freshNotice.terminalId);
  }, [freshNotice]);
  // The notice its project's card shows, one object while it stays the same: a card whose props did not change skips its render.
  const cardNotice = useMemo(() => roleNotice ? {
    ...roleNotice, onShown: freshNotice ? acknowledgeRoleNotice : undefined,
    dismiss: () => { acknowledgeRoleNotice(); setShownNotice({ key: noticeKey(roleNotice), notice: false }); },
  } : undefined, [roleNotice, freshNotice, acknowledgeRoleNotice]);
  useWorkspaceAppearance(workspace);
  useEffect(paceMarks, []);
  const shown = !!workspace;
  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(loadViewsAhead, VIEWS_DELAY);
    return () => clearTimeout(timer);
  }, [shown]);
  const [agents, setAgents] = useState<AgentsState | null>(null);
  // Native full screen (F11, ⌃⌘F or an expanded project): the title bar auto-hides there.
  const [fullScreen, setFullScreen] = useState(false);
  const [agentsDismissed, setAgentsDismissed] = useState(false);
  const [settingsSection, setSettingsSection] = useState('appearance'), [settingsFocus, setSettingsFocus] = useState(false);
  const [updates, setUpdates] = useState<AppUpdateState | null>(null);
  const [query, setQuery] = useState('');
  // The search box shows once its shortcut or the app menu opens it.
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
  // Why the first read of the workspace failed: the start screen says so until a workspace arrives, not for a passing message's 10 seconds.
  const [startupError, setStartupError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [sshAuth, setSSHAuth] = useState<SSHAuthPrompt[]>([]);
  const [expandedByProject, setExpandedByProject] = useState<Readonly<Record<string, string[]>>>({});
  // The open file of the project shown; those of the others wait in leftFiles.
  const [previewFile, setPreviewFile] = useState<OpenFile | null>(null), leftFiles = useRef(new Map<string, OpenFile>());
  const shownFile = useRef(previewFile); shownFile.current = previewFile;
  const places = useRef<readonly Place[]>([]), layout = useRef<HTMLDivElement>(null);
  const projectIds = workspace?.projects.map(project => project.id).join('\n');
  // What is kept of a removed project goes with it, and once its editor, which may ask about unsaved text, has let it go.
  useEffect(() => {
    if (projectIds === undefined) return;
    const known = new Set(projectIds.split('\n'));
    for (const id of leftFiles.current.keys()) if (!known.has(id)) leftFiles.current.delete(id);
    setExpandedByProject(folders => ofProjects(folders, known));
  }, [projectIds, focusedId]);
  const [changeRevision, setChangeRevision] = useState(0);
  const editorGuard = useRef<EditorGuard | null>(null);
  const navigationGuard = useRef<Promise<boolean> | null>(null);
  const registerEditorGuard = useCallback((guard: EditorGuard | null) => { editorGuard.current = guard; }, []);
  const allowNavigation = useCallback(() => {
    if (navigationGuard.current) return navigationGuard.current;
    const promise = Promise.resolve(editorGuard.current?.() ?? true).finally(() => { navigationGuard.current = null; });
    navigationGuard.current = promise; return promise;
  }, []);
  // Leaves the open file once its editor allows it. The editor goes in the same step as its answer: drawn later, it would still take keys that nothing saves.
  const leave = useCallback(async (go: () => void) => {
    if (!await allowNavigation()) return false;
    if (editorGuard.current) flushSync(go); else go();
    return true;
  }, [allowNavigation]);
  const queryInput = useRef<HTMLInputElement>(null);
  const errorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportError = useCallback((message: string) => {
    setError(message);
    if (errorTimer.current) clearTimeout(errorTimer.current);
    errorTimer.current = setTimeout(() => setError(null), 10000);
  }, []);
  // failed: the message to show for an error, when the error alone does not say what it stopped.
  const perform = useCallback(async <T,>(promise: Promise<Result<T>>, failed = (message: string) => message) => {
    try { const result = await promise; if (!result.ok) { reportError(failed(result.error)); return; } return result.value; }
    catch (err) { reportError(failed(String(err))); }
  }, [reportError]);
  const reorder = useProjectReorder(!focusedId && !addOpen && !settingsOpen && !sshAuth.length && (workspace?.projects.length || 0) > 1, query,
    workspace?.projects.map(project => project.id) || [], ids => perform(api.reorderProjects(ids)));
  // Goes to a project (fileAt), or with null to the overview. The file and the project are shown in one step, so an editor already open on that
  // file stays. A sidebar left with a dialog over it starts anew (LAYERS).
  const focusProject = useCallback((id: string | null, file?: string | null) => leave(() => {
    if (layout.current?.ownerDocument.querySelector(LAYERS)) places.current = places.current.slice(1);
    setPreviewFile(fileAt(leftFiles.current, shownFile.current, id, file)); setFocusedId(id);
  }), [setFocusedId, leave]);
  const showConversation = useCallback((id: string) => focusProject(id, null), [focusProject]);
  const returnToGrid = useCallback(async () => { await focusProject(null); }, [focusProject]);
  // The Agent tab's group chat and @ ask for the room: the file or change preview closes, after the unsaved-edits question.
  const showRoom = useCallback(() => leave(() => setPreviewFile(null)), [leave]);
  // A folder of the project open in the workbench is shown in its file tree; what is open beside the tree stays.
  const showProjectLocation = useCallback(async (id: string, result: ProjectLocation | undefined) => {
    if (!result || result.kind === 'external' || result.kind === 'directory' && revealInTree(id, result.path, true)) return;
    await focusProject(id, result.kind === 'file' ? result.path : undefined);
  }, [focusProject]);
  const openTerminalLink = useCallback(async (id: string, target: string) => {
    await showProjectLocation(id, await perform(api.openLink(id, target)));
  }, [perform, showProjectLocation]);
  // A file or folder named in a terminal or a conversation opens in a popup over what is on screen: only a project's
  // header or a shortcut opens its page. With that page already open, a folder is shown in its file tree instead.
  const openLinkInPopup = useCallback(async (id: string, target: string) => {
    const result = await perform(api.openLink(id, target));
    if (!result || result.kind === 'external' || result.kind === 'directory' && revealInTree(id, result.path, true)) return;
    showPopup({ kind: result.kind === 'file' ? 'file' : 'folder', projectId: id, path: result.path });
  }, [perform]);
  const popup = usePopup();
  // The list of questions, from its first opening on: closed it keeps the words in its fields and the projects it last showed, and is not drawn for new ones.
  const questions = workspace?.ownerQuestions ?? NO_QUESTIONS, listShown = useSyncExternalStore(followShown, questionsShown, questionsShown);
  const listed = useRef<Workspace['projects'] | null>(null);
  if (listShown && workspace) listed.current = workspace.projects;
  const listProjects = listed.current;
  const crowded = useSyncExternalStore(followWidth, () => listShown && matchMedia(CROWDED).matches);
  // Told before the window is drawn anew with the list or without it.
  useEffect(() => followShown(keepPlaces), []);
  const revealProject = useCallback(async (id: string) => {
    await showProjectLocation(id, await perform(api.revealProject(id)));
  }, [perform, showProjectLocation]);

  useEffect(() => {
    if (!workspace) return;
    pruneSplits(new Set(workspace.projects.flatMap(project => project.terminals.map(terminal => terminal.id))));
    // A terminal closed or a project removed: the stores that keep its session and room let them go.
    workspaceShown(workspace.projects);
    keepDrafts(new Set(workspace.projects.map(project => project.id)));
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
  // Every frame the window asks for its own work is let go with it.
  const frames = useRef(new Set<number>());
  const nextFrame = useCallback<NextFrame>(run => {
    const id = requestAnimationFrame(() => { frames.current.delete(id); run(); });
    if (id) frames.current.add(id);
  }, []);
  useEffect(() => () => {
    if (switchTimer.current) clearTimeout(switchTimer.current);
    frames.current.forEach(id => cancelAnimationFrame(id)); frames.current.clear();
  }, []);
  useEffect(() => {
    const remember = (event: FocusEvent) => { const id = (event.target as Element | null)?.closest?.<HTMLElement>('[data-project-id]')?.dataset.projectId; if (id) lastProject.current = id; };
    document.addEventListener('focusin', remember);
    return () => document.removeEventListener('focusin', remember);
  }, []);
  const focusProjectRef = useRef(focusProject); focusProjectRef.current = focusProject;
  useEffect(() => {
    if (!api) return;
    let live = true, pushed = false;
    // A value main pushes as it changes and is asked once here: an answer that comes after a push, or after the window let go, is older than what it has.
    const follow = <T,>(listen: (apply: (value: T) => void) => () => void, ask: () => Promise<Result<T>>, apply: (value: T) => void) => {
      let heard = false;
      const off = listen(value => { heard = true; apply(value); });
      void perform(ask()).then(value => { if (live && !heard && value !== undefined && value !== null) apply(value); });
      return off;
    };
    // The load is SystemLoadNotice's own: a new number there draws nothing here.
    const offState = api.onState(state => { pushed = true; setWorkspace(previous => keepUnchanged(previous, { ...state, systemLoad: null })); });
    const offFocus = api.onFocusProject(id => focusProjectRef.current(id, null));
    const offError = api.onError(reportError);
    const offUpdates = follow(apply => api.onUpdateState(apply), () => api.getUpdateState(), setUpdates);
    const offAgents = follow(apply => api.onAgents(apply), () => api.getAgents(), setAgents);
    const offFullScreen = follow(apply => api.onFullScreen(apply), () => api.isFullScreen(), value => { if (typeof value === 'boolean') setFullScreen(value); });
    const offAuth = follow(apply => api.onSSHAuth(apply), () => api.getSSHAuth(), setSSHAuth);
    const offEditor = api.onEditorClose(id => { void allowNavigation().then(accepted => api.editorCloseResult(id, accepted), () => api.editorCloseResult(id, false)); });
    api.getState().then(result => { if (!live) return; if (!result.ok) setStartupError(result.error); else if (!pushed && result.value) setWorkspace({ ...result.value, systemLoad: null }); },
      (err: unknown) => { if (live) setStartupError(String(err)); })
      // A launch by `agentrix <folder>` shows its project once the workspace is here.
      .then(() => perform(api.takeLaunchProject())).then(id => { if (live && id) void focusProjectRef.current(id); });
    return () => {
      live = false;
      offState(); offFocus(); offError(); offUpdates(); offAgents(); offFullScreen(); offAuth(); offEditor();
      if (errorTimer.current) clearTimeout(errorTimer.current);
    };
  }, [perform, reportError, allowNavigation]);
  // A card that sends the owner to a settings page (the launcher's incomplete Claude Code) asks with this event.
  useEffect(() => {
    // An event sent without its detail, or with no page named, still opens the settings, on the page they show by default.
    const open = (event: Event) => {
      const { section, focus } = (event as CustomEvent<{ section?: unknown; focus?: boolean } | null>).detail ?? {};
      setSettingsSection(typeof section === 'string' && section ? section : 'appearance'); setSettingsFocus(!!focus); setSettingsOpen(true);
    };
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
  // In the overview the card last used or holding the focus counts only while it is on screen: one the search hides or one removed is no target.
  const currentProject = useCallback(() => focusedId || [lastProject.current, document.activeElement?.closest<HTMLElement>('[data-project-id]')?.dataset.projectId]
    .find(id => !!id && navigation.current.includes(id)), [focusedId]);
  const openSearch = useCallback(() => { setSearchOpen(true); nextFrame(() => queryInput.current?.focus()); }, [nextFrame]);
  // What a shortcut does; the app menu's commands of the same name run it too.
  const runAction = useCallback((action: ShortcutAction) => {
    if (action === 'search') { if (!focusedId) openSearch(); }
    else if (action === 'addProject') setAddOpen(true);
    else if (action === 'voice') void quickDictation(reportError);
    else if (action === 'overview') void returnToGrid();
    else if (action === 'settings') setSettingsOpen(true);
    else if (action === 'newTerminal') {
      // A new split in the current project, ready to type in.
      const id = currentProject();
      if (!id) { reportError(t('先点一下要分屏的项目，再按 {key}。', { key: shortcut('newTerminal') })); return; }
      void (async () => {
        if (!focusedId && !await showConversation(id)) return;
        const terminal = await perform(api.addTerminal(id));
        if (terminal) focusTerminalWhenReady(terminal, nextFrame);
      })();
    }
    else if (action === 'removeProject') {
      const id = currentProject();
      if (!id) { reportError(t('先点一下要移除的项目，再按 {key}。', { key: shortcut('removeProject') })); return; }
      void perform(api.removeProject(id));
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
        nextFrame(() => {
          if (lastProject.current === next) document.querySelector<HTMLElement>(`[data-project-id="${CSS.escape(next)}"]`)?.scrollIntoView({ block: 'nearest' });
        });
      });
      else { focusOverviewProject(next); showProjectSwitch(next); }
    }
  }, [focusedId, currentProject, returnToGrid, focusProject, showConversation, perform, reportError, showProjectSwitch, nextFrame, openSearch]);
  useEffect(() => {
    // App shortcuts (configurable in settings). In text boxes and the editor, standard editing keys such as
    // Ctrl+A keep their meaning; in terminals and elsewhere the shortcut wins, before xterm sees the key.
    // Modal dialogs (including recording a new shortcut) block everywhere; terminal popups keep their own keys.
    const handler = (event: KeyboardEvent) => handleAppShortcut(document, event, runAction);
    document.addEventListener('keydown', handler, true);
    return () => document.removeEventListener('keydown', handler, true);
  }, [runAction]);

  // The title bar's two pages: 总览, the grid of every project, and 工作台, one project expanded. The native title bar
  // still calls the overview 'decisions': the IPC keeps that value until the main process renames it.
  const page: TitlebarView = focusedId ? 'workspace' : 'decisions';
  // 工作台 from the overview expands the project last expanded, or the first one; with no project the overview stays.
  const lastFocused = useRef<string | null>(null);
  useEffect(() => { if (focusedId) lastFocused.current = focusedId; }, [focusedId]);
  const latestProjects = useRef(workspace?.projects); latestProjects.current = workspace?.projects;
  const openWorkbench = useCallback(() => {
    const ids = latestProjects.current?.map(project => project.id) ?? [];
    const id = ids.find(known => known === lastFocused.current) ?? ids[0];
    if (!focusedId && id) void focusProject(id);
  }, [focusedId, focusProject]);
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
  // Set before the parts below and the children render, so every t() in this render uses the chosen language.
  if (workspace) { applyLanguage(workspace.settings.language); applyShortcuts(workspace.settings.shortcuts); }
  const setPreference = useCallback((patch: Partial<Settings>, failed?: (message: string) => string) => { perform(api.settings(patch), failed); }, [perform]);

  // Main sends a state many times a second while projects work, and each renders this window. The parts below are kept as elements while nothing they show
  // changes, which React then skips; the words and key labels in them follow the language and the shortcuts.
  const { language, shortcuts, activityPane, autoSave, hideTreeNoise } = workspace?.settings ?? {} as Partial<Settings>;
  const focus = workspace?.projects.find(p => p.id === focusedId);
  // A round is seen as it ends, or as its project or the window comes to the front: never under an open file, which hides the conversation.
  const inFront = useSyncExternalStore(followFront, isInFront);
  // Of two positions only the Researcher's answers are news for the owner, and seen while its conversation is the one shown.
  const position = useSyncExternalStore(watchPicks, () => positionShown(focus));
  const seesRound = !!focus && inFront && !popup && previewFile?.projectId !== focus.id && (position ? answerSeen(focus, position) : roundToSee(focus));
  useEffect(() => { if (seesRound && focusedId) void perform(api.acknowledge(focusedId)); }, [seesRound, focusedId, focus?.unread, focus?.lastCompletedAt, perform]);
  // Two positions: the right column sets the team. Without room beside the conversation it folds, and opens over it for the project it was asked for.
  const team = position !== null, folded = useSyncExternalStore(followWidth, () => team && (crowded || matchMedia(NARROW).matches));
  const [columnOver, setColumnOver] = useState<string | null>(null), over = folded && !!focusedId && columnOver === focusedId && !previewFile;
  const columnOpen = team && !previewFile && (folded ? over : !!activityPane);
  useEffect(() => { setColumnOver(id => folded && id === focusedId ? id : null); }, [folded, focusedId]);
  // Where the list of questions lies over the window too, one of the two shows.
  const oneOver = useSyncExternalStore(followWidth, () => team && listShown && matchMedia(ONE_OVER).matches);
  useEffect(() => { if (oneOver) setColumnOver(null); }, [oneOver]);
  const openColumn = useCallback((id: string) => { if (questionsShown() && matchMedia(ONE_OVER).matches) showQuestions(false); setColumnOver(id); }, []);
  const toggleColumn = useCallback(() => {
    if (!folded) setPreference({ activityPane: !activityPane }); else if (over || !focusedId) setColumnOver(null); else openColumn(focusedId);
  }, [folded, over, activityPane, focusedId, openColumn, setPreference]);
  const closeColumn = useCallback(() => { setColumnOver(null); document.querySelector<HTMLElement>('.titlebar .activity-toggle')?.focus(); }, []);
  useLayoutEffect(() => { placeColumn(team && focusedId ? { projectId: focusedId, over, close: closeColumn, onError: reportError } : null); },
    [team, focusedId, over, closeColumn, reportError]);
  const showColumn = useRef((_id: string) => {});
  showColumn.current = id => { if (matchMedia(NARROW).matches || questionsShown() && matchMedia(CROWDED).matches) openColumn(id); else setPreference({ activityPane: true }); };
  useEffect(() => {
    const show = (event: Event) => {
      const id = (event as CustomEvent<{ projectId?: string } | null>).detail?.projectId;
      if (id) void focusProjectRef.current(id, null).then(shown => { if (shown) showColumn.current(id); });
    };
    window.addEventListener(TEAM_COLUMN, show);
    return () => window.removeEventListener(TEAM_COLUMN, show);
  }, []);
  useEffect(() => guardDrafts(), []);
  const expanded = !!focusedId, updateReady = updates?.status === 'ready', paneToggle = !!focus && !previewFile && !crowded && !team;
  const searchShown = !expanded && (searchOpen || !!query);
  // macOS full screen has no title bar of its own (the system menu bar slides over the page's top edge, so a bar that hid there would only flash); the search box brings it back, in flow.
  const bareTitlebar = isMac && fullScreen && !searchShown;
  const titlebar = useMemo(() => !bareTitlebar && <div className="titlebar">
    {!isMac && <AppMenu fullScreen={fullScreen} canReturn={expanded} updateReady={updateReady}
      onAddProject={() => setAddOpen(true)} onSearch={openSearch} onReturn={returnToGrid} onFullScreen={() => api.toggleFullScreen()}
      onSettings={() => setSettingsOpen(true)} onInstallUpdate={installUpdate} />}
    {!nativeTitlebar && <nav className="home-nav" aria-label={t('页面')}>
      <button type="button" aria-current={expanded ? undefined : 'page'} aria-label={t('返回总览')} title={t('返回总览 · {key}', { key: shortcut('overview') })} onClick={() => void returnToGrid()}><SquaresFour size={NAV_ICON_SIZE} />{t('总览')}</button>
      <button type="button" aria-current={expanded ? 'page' : undefined} onClick={openWorkbench}><CirclesFour size={NAV_ICON_SIZE} />{t('工作台')}</button>
    </nav>}
    <div className="titlebar-space" />
    <div className="titlebar-tools">
      {/* Search opens from its shortcut (Ctrl+Shift+F by default, configurable) or the app menu and shows while in use. Settings and adding a project are in
          the app menu; with a project open, the activity pane's toggle sits here, where the pane is also hidden below 1001px (workspace.css). */}
      {searchShown && <div className="search-input"><MagnifyingGlass size={16} /><input ref={queryInput} placeholder={t('搜索项目或路径…')} aria-label={t('搜索项目')} value={query} onChange={e => setQuery(e.target.value)} onBlur={() => { if (!query) setSearchOpen(false); }} onKeyDown={event => { if (event.key === 'Escape') { setQuery(''); setSearchOpen(false); } }} />{query ? <IconButton label={t('清除搜索')} onClick={() => setQuery('')}><X size={16} /></IconButton> : <kbd>{shortcut('search')}</kbd>}</div>}
      <QuestionsButton questions={questions} />
      {paneToggle && <IconButton label={activityPane ? t('隐藏活动栏') : t('显示活动栏：用量、团队与模型')} className={`activity-toggle ${activityPane ? 'is-active' : ''}`} onClick={() => setPreference({ activityPane: !activityPane })}><ListChecks size={16} /></IconButton>}
      {team && focusedId && !previewFile && <TeamColumnButton projectId={focusedId} open={columnOpen} toggle={toggleColumn} />}
    </div>
    <div className="window-actions"><IconButton label={t('最小化')} onClick={() => api.minimize()}><Minus size={16} /></IconButton><IconButton label={t('最大化或还原')} onClick={() => api.maximize()}><Square size={12} /></IconButton><IconButton label={t('关闭窗口')} className="window-close" onClick={() => api.close()}><X size={16} /></IconButton></div>
  </div>,
  [bareTitlebar, fullScreen, expanded, updateReady, nativeTitlebar, searchShown, query, questions, paneToggle, activityPane, team, focusedId, previewFile, columnOpen, toggleColumn,
    openSearch, returnToGrid, openWorkbench, installUpdate, setPreference, language, shortcuts]);
  // Every project's name and state for the head of the sidebar: the same object while they read the same, however often main sends the projects.
  const told = useMemo(() => JSON.stringify((workspace?.projects ?? []).map((project): ProjectLine => ({ id: project.id, name: project.name, state: projectState(project).kind }))),
    [workspace?.projects]);
  const projectLines = useMemo<ProjectLine[]>(() => JSON.parse(told), [told]);
  const sidebar = useMemo(() => focus && <AgentTabScope.Provider value={focus.id}><AgentSidebar project={focus} previewOpen={previewFile?.projectId === focus.id} onShowRoom={showRoom}>
    {agent => <ProjectExplorer key={focus.id} project={focus} agentPanel={agent.panel} agentRunning={agent.running} foot={agent.foot}
    projects={projectLines} onOpenProject={(id, talk) => void focusProjectRef.current(id, talk ? null : undefined)}
    talk={position && { shown: position === 'researcher' && previewFile?.projectId !== focus.id,
      open: () => void showRoom().then(shown => { if (shown) pick(focus.id, positionPanes(focus)!.researcher); }) }}
    hideNoise={!!hideTreeNoise} onHideNoiseChange={hideTreeNoise => setPreference({ hideTreeNoise })}
    onFilesRemoved={paths => setPreviewFile(current => current?.projectId === focus.id && paths.some(path => current.path === path || current.path.startsWith(path + '/')) ? null : current)}
    onPathRenamed={(oldPath, newPath) => setPreviewFile(current => current?.projectId === focus.id && (current.path === oldPath || current.path.startsWith(oldPath + '/')) ? { projectId: focus.id, path: newPath + current.path.slice(oldPath.length) } : current)}
    expandedPaths={expandedByProject[focus.id] ?? ['']} selectedFile={previewFile?.projectId === focus.id ? previewFile.path : null} changeRevision={changeRevision}
    onOpenChange={async (path, mode) => { if (previewFile?.projectId === focus.id && previewFile.path === path && previewFile.diff === mode) return; await leave(() => setPreviewFile({ projectId: focus.id, path, diff: mode === 'file' ? undefined : mode })); }}
    onExpandedChange={paths => setExpandedByProject(value => ({ ...value, [focus.id]: paths }))}
    onSelectFile={async path => { if (previewFile?.projectId === focus.id && previewFile.path === path && !previewFile.diff) return; await leave(() => setPreviewFile({ projectId: focus.id, path })); }} />}</AgentSidebar></AgentTabScope.Provider>,
  [focus, projectLines, position, previewFile, hideTreeNoise, expandedByProject, changeRevision, showRoom, leave, setPreference, language, shortcuts]);
  // The sidebars shown before stay behind this one: hidden, each keeps its state, runs nothing and is not drawn again.
  const sidebars = useMemo(() => {
    places.current = keepSidebars(places.current, focus && sidebar ? { id: focus.id, view: sidebar } : null, new Set(projectIds?.split('\n')));
    return places.current.map(({ id, view }) => <Activity key={id} mode={id === focus?.id ? 'visible' : 'hidden'}>{view}</Activity>);
  }, [focus?.id, sidebar, projectIds]);
  const openFile = useMemo(() => !focusedId || previewFile?.projectId !== focusedId ? null : previewFile.diff
    ? <GitDiffView key={`${focusedId}:${previewFile.path}:${previewFile.diff}`}
      projectId={focusedId} filePath={previewFile.path} mode={previewFile.diff} onClose={() => setPreviewFile(null)}
      onOpenFile={() => setPreviewFile({ projectId: focusedId, path: previewFile.path })} onError={reportError} onChanged={() => setChangeRevision(value => value + 1)} />
    : <FilePreview key={`${focusedId}:${previewFile.path}`} projectId={focusedId}
      filePath={previewFile.path} onClose={() => void leave(() => setPreviewFile(null))} autoSave={!!autoSave}
      onOpenLink={target => openTerminalLink(focusedId, target)} onError={reportError} registerGuard={registerEditorGuard} />,
  [focusedId, previewFile, autoSave, leave, openTerminalLink, reportError, registerEditorGuard, language, shortcuts]);
  const filePopup = useMemo(() => popup && <FilePopup target={popup} onError={reportError} />, [popup, reportError, language, shortcuts]);
  const seatsHost = useMemo(() => <SeatsHost onError={reportError} />, [reportError, language, shortcuts]);
  const voiceOverlay = useMemo(() => <VoiceOverlay />, [language, shortcuts]);
  const loadNotice = useMemo(() => <SystemLoadNotice />, [language]);
  // No project expanded: a small card's run line or role name opens its member's window over the overview; the card stays folded.
  const memberWindow = useMemo(() => !focus && <OverviewMemberWindow projects={workspace?.projects ?? []} />, [focus, workspace?.projects, language, shortcuts]);
  const questionsPanel = useMemo(() => listProjects
    && <QuestionsPanel questions={questions} projects={listProjects} language={language ?? 'en'} onOpenProject={showConversation} />, [questions, listProjects, showConversation, language]);
  // A project the dialog added takes the keyboard to its message box in the commit the dialog goes with, so no key typed after it is lost. Not over another
  // window, and its card stays folded.
  const beforeAdd = useRef<{ ids: ReadonlySet<string>; added: boolean } | null>(null);
  useLayoutEffect(() => {
    const before = beforeAdd.current, ids = (latestProjects.current ?? []).map(({ id }) => id);
    beforeAdd.current = addOpen ? { ids: new Set(ids), added: false } : null;
    const fresh = !addOpen && before?.added && ids.find(id => !before.ids.has(id));
    if (fresh && !document.querySelector(LAYERS)) focusOverviewProject(fresh);
  }, [addOpen]);
  const projectAdded = useCallback(() => { setQuery(''); if (beforeAdd.current) beforeAdd.current.added = true; }, []);
  const addProject = useMemo(() => addOpen && <AddProjectDialog onClose={() => setAddOpen(false)} onAdded={projectAdded} onError={reportError} />,
    [addOpen, reportError, language, shortcuts]);
  if (!api) return <div className="startup-message"><SquaresFour size={38} /><h1>{t('Kapelo 是桌面应用')}</h1><p>{t('请在项目目录运行 npm start，或双击打包后的应用。')}</p></div>;
  if (!workspace) return startupError
    ? <div className="startup-message is-failed" role="alert"><WarningCircle size={34} /><h1>{t('工作区没能打开')}</h1><p>{startupError}</p></div>
    : <div className="startup-message" role="status"><SquaresFour size={34} /><p>{error || t('正在打开工作区…')}</p></div>;
  const { projects, settings } = workspace;
  const projectRecords = new Map(projects.map(project => [project.id, project]));
  const orderedProjects = reorder.order ? reorder.order.flatMap(id => projectRecords.get(id) || []) : projects;
  const normalizedQuery = query.toLowerCase();
  const visible = normalizedQuery ? projects.filter(p => `${p.name} ${p.path} ${p.ssh?.host || ''}`.toLowerCase().includes(normalizedQuery)) : projects;
  const visibleIds = new Set(visible.map(p => p.id));
  const columns = gridColumns(visible.length);
  const rows = Math.max(1, Math.ceil(visible.length / columns));
  navigation.current = (focusedId ? orderedProjects : orderedProjects.filter(project => visibleIds.has(project.id))).map(project => project.id);
  const switchProject = projectSwitch && projectRecords.get(projectSwitch.id);
  const switchPosition = projectSwitch ? navigation.current.indexOf(projectSwitch.id) + 1 : 0;
  const closeGuide = () => { setGuide(null); if (settings.guideVersion !== workspace.version) setPreference({ guideVersion: workspace.version }); };
  // Shown inside the settings while they are open: a modal dialog covers everything outside it and takes it from the pointer and the screen reader.
  const errorToast = error && <div className="notice-toast error-toast" role="alert"><Info size={16} />
    <span>{error}</span>
    <IconButton label={t('关闭提示')} onClick={() => setError(null)}><X size={16} /></IconButton>
  </div>;

  const autoHideTitlebar = fullScreen && !isMac && workspace.autoHideTitlebar;
  return <div ref={focusMotionRoot} className={`app-shell ${focusedId ? 'focus-mode' : ''} ${focus ? 'has-sidebar' : ''} ${fullScreen ? 'is-fullscreen' : ''} ${autoHideTitlebar ? 'titlebar-auto' : ''} ${bareTitlebar ? 'titlebar-bare' : ''} ${listShown ? 'has-questions' : ''}${team ? ' has-team-column' : ''}${over ? ' has-team-over' : ''}`} style={{ '--terminal-font-size': `${settings.fontSize}px` } as CSSProperties}>
    {autoHideTitlebar && <div className="titlebar-reveal" aria-hidden="true" />}
    {titlebar}
    <div ref={layout} className="workspace-layout">
      {sidebars}
      <main className="main-workspace">
        {projectSwitch && switchProject && switchPosition > 0 ? <ProjectSwitchHud target={{ name: switchProject.name, index: orderedProjects.indexOf(switchProject) + 1, position: switchPosition,
          total: navigation.current.length, sequence: projectSwitch.sequence }} /> : NO_SWITCH}
        {agents && !agents.codex.installed && !agents.claude.installed && !agents.agy.installed && !agentsDismissed && <div className="workspace-warning agents-warning"><Info size={16} /><span>{t('未检测到 {agents}。Kapelo 靠这些命令行工具工作，至少安装一个后才能开始对话。', { agents: cliNames() })}</span><button type="button" className="button secondary small" onClick={() => { setSettingsSection('agents'); setSettingsOpen(true); }}>{t('去安装')}</button><IconButton label={t('关闭提示')} onClick={() => setAgentsDismissed(true)}><X size={16} /></IconButton></div>}
        {workspace.warning && <div className="workspace-warning"><Info size={16} />{t(workspace.warning)}</div>}
        {openFile}
        <div className={`grid-area ${!projects.length ? 'empty-area' : ''} ${focusedId && previewFile?.projectId === focusedId ? 'is-covered' : ''}`}>
          {!projects.length ? <div className="empty-workspace">
            <h2>{t('每个项目，一张卡片。')}</h2><p>{t('添加项目文件夹，打开就进入它的群聊：总指挥带着你挑的团队干活。')}<br />{t('卡片亮起时，点开看结果，再继续下一轮。')}</p>
            <p className="agents-empty-note">{t('需要已安装 {agents} 中的一个；可在设置的「编码助手」里查看和安装。', { agents: cliNames() })}</p>
            <button className="button primary" onClick={() => setAddOpen(true)}><FolderSimplePlus size={16} />{t('添加第一个项目')}</button>
            <div className="empty-hints"><span><i className="status-dot" aria-hidden="true" />{t('等待你查看')}</span><span><CheckCircle weight="fill" size={12} />{t('已查看')}</span></div>
          </div> : <>
            {!focusedId && !visible.length && <div className="no-results"><MagnifyingGlass size={30} weight="light" /><h2>{t('没有找到匹配项目')}</h2><p>{t('试试其他项目名称或目录。')}</p><button className="button secondary small" onClick={() => setQuery('')}>{t('重置搜索')}</button></div>}
            <div className={`agentrix ${reorder.drag ? 'is-reordering' : ''}`} onPointerDown={reorder.onPointerDown} onClickCapture={reorder.onClickCapture} style={{ '--columns': columns, '--rows': rows, display: !focusedId && !visible.length ? 'none' : undefined } as CSSProperties}>
              {orderedProjects.map((project, index) => {
                const hidden = focusedId ? focusedId !== project.id : !visibleIds.has(project.id), focused = focusedId === project.id && !previewFile;
                return <div key={project.id} className={`project-slot ${reorder.drag?.id === project.id ? 'drag-placeholder' : ''}`} data-project-slot={project.id} style={{ display: hidden ? 'none' : undefined }}><ProjectCard project={project} index={index}
                  hidden={hidden} focused={focused}
                  // Only the expanded card has the pane, which shows what is installed: the others are not drawn for either.
                  activityOpen={focused && (team ? columnOpen : settings.activityPane && !crowded)} installations={focused ? agents : undefined}
                  // Another project is expanded: this card's conversation and clocks rest until it shows again (a card a search hides keeps them).
                  paused={Boolean(focusedId && focusedId !== project.id)}
                  roleNotice={cardNotice?.projectId === project.id ? cardNotice : undefined}
                  navTarget={projectSwitch?.id === project.id ? projectSwitch.sequence : undefined}
                  navPosition={projectSwitch?.id === project.id && switchPosition > 0 ? t('{position} / {total}', { position: switchPosition, total: navigation.current.length }) : undefined}
                  fontSize={settings.fontSize} language={settings.language} shortcuts={settings.shortcuts} onFocus={focusProject} onAction={perform} onError={reportError} onOpenLink={openLinkInPopup} onRevealProject={revealProject}
                  dragging={reorder.drag?.id === project.id} /> </div>;
              })}
              {reorder.drag && <div className="reorder-hint" role="status">{t('拖动项目排序 · 松开完成')}<span>{t('Esc 取消')}</span></div>}
            </div>
          </>}
        </div>
      </main>
      {questionsPanel}
    </div>
    {loadNotice}
    {filePopup}
    {seatsHost}
    {memberWindow}
    {!settingsOpen && errorToast}
    {guide === 'tour' && <GuideTour projects={projects} focusedId={focusedId} withAdd={tourWithAdd.current} onClose={closeGuide} />}
    {guide && guide !== 'tour' && <UsageGuide version={workspace.version} start={guide} onTour={startTour} onClose={closeGuide} />}
    {settingsOpen && <SettingsDialog notice={errorToast}
      settings={settings} projects={workspace.projects} projectId={focus?.id} uiZoom={workspace.uiZoom} localShell={workspace.localShell ?? null} agents={agents} onAgents={setAgents} initialSection={settingsSection} focusOnOpen={settingsFocus} updates={updates} onGuide={() => { setSettingsOpen(false); setSettingsSection('appearance'); startTour(); }} onCheckUpdate={() => { perform(api.checkForUpdates()); }} onInstallUpdate={installUpdate} onDownloadPage={() => { perform(api.openDownloadPage()); }} close={() => { setSettingsOpen(false); setSettingsSection('appearance'); setSettingsFocus(false); }} update={setPreference} quit={() => perform(api.quit())} />}
    {addProject}
    {sshAuth[0] && <SSHAuthDialog key={sshAuth[0].id} request={sshAuth[0]} />}
    {voiceOverlay}
  </div>;
}
