import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import {
  ArrowsOutSimple, Terminal as TerminalIcon, Power, ArrowCounterClockwise, Monitor, Cpu, Info, Globe,
  MagnifyingGlassPlus, BookOpen, FloppyDisk, Palette, Robot, Keyboard, ImageSquare, ArrowLeft, X,
} from '@phosphor-icons/react';
import type { AgentsState, AppUpdateState, Project, Settings, Workspace } from '../../shared/types';
import { VoiceSettings } from '../voice/VoiceSettings';
import { t } from '../../shared/i18n';
import { cliNames } from '../../shared/cli-names';
import { ShortcutSettings } from '../shortcuts/ShortcutSettings';
import { AgentsSettings } from '../agents/AgentsSettings';
import { AgentRuntimeSettings } from './AgentRuntimeSettings';
import { commandShortcut, isMac } from '../../shared/platform';
import { TerminalFontSettings } from './TerminalFontSettings';
import { UserAvatarSetting } from './UserAvatarSetting';
import { showModalHeld, spread } from '../../shared/held-turns.ts';
import { Select } from '../../shared/Select';
import { ProjectImagesSettings } from './ProjectImagesSettings';
import { AboutSettings } from './AboutSettings';
import { steps as ZOOM_STEPS } from '../../../electron/window-zoom.json';

// failed: the message to show if the save fails, made from its error; without it the error is shown as it is.
type Update = (patch: Partial<Settings>, failed?: (message: string) => string) => void;
type PageProps = { settings: Settings; update: Update };

const without = (pending: Partial<Settings>, gone: (key: keyof Settings) => boolean) =>
  Object.fromEntries(Object.entries(pending).filter(([key]) => !gone(key as keyof Settings))) as Partial<Settings>;

// A change shows in its control at once and is saved behind it. Once the saved settings say the same it is theirs again; a save that failed puts back
// what is saved, and the window's message says why. A newer change of the same setting outlives the failure of an older one. The hotwords box shows its own
// typed words, keeps them when a save fails and follows only what is saved (the store trims them), so they are left out.
export function useSettingsShown(settings: Settings, save: Update) {
  const [pending, setPending] = useState<Partial<Settings>>({}), latest = useRef(save);
  latest.current = save;
  useEffect(() => {
    setPending(now => Object.keys(now).length ? without(now, key => JSON.stringify(now[key]) === JSON.stringify(settings[key])) : now);
  }, [settings]);
  const update = useCallback<Update>((patch, failed) => {
    const { voiceHotwords: _typed, ...atOnce } = patch;
    setPending(now => ({ ...now, ...atOnce }));
    latest.current(patch, message => {
      setPending(now => without(now, key => Object.hasOwn(patch, key) && now[key] === patch[key]));
      return failed ? failed(message) : message;
    });
  }, []);
  const shown = useMemo(() => ({ ...settings, ...pending }), [settings, pending]);
  return { shown, update };
}

// The appearance page's rows; 管理… opens the project thumbnails in its place.
function appearanceRows({ settings, update, uiZoom, openImages }: PageProps & { uiZoom?: Workspace['uiZoom']; openImages: () => void }) {
  return <>
    <label className="setting-row"><span><Globe size={19} /><span><b>{t('语言')}</b><small>{t('界面与提示的语言')}</small></span></span>
      <Select label={t('语言')} value={settings.language} onChange={value => update({ language: value as Settings['language'] })}
        options={[{ value: 'zh', label: '中文' }, { value: 'en', label: 'English' }]} /></label>
    <label className="setting-row"><span><MagnifyingGlassPlus size={19} /><span><b>{t('界面缩放')}</b>
      <small>{t('界面和文字按同一比例缩放；自动：按当前显示器调整')}</small></span></span>
      <Select label={t('界面缩放')} value={settings.uiZoom === null ? 'auto' : String(settings.uiZoom)}
        onChange={value => update({ uiZoom: value === 'auto' ? null : Number(value) })}
        options={[{ value: 'auto', label: settings.uiZoom === null ? t('自动（当前 {n}%）', { n: uiZoom ?? 100 }) : t('自动') },
          ...ZOOM_STEPS.map(step => ({ value: String(step), label: `${step}%` }))]} /></label>
    <UserAvatarSetting avatar={settings.userAvatar} update={userAvatar => update({ userAvatar })} />
    <div className="setting-row" data-project-images-setting><span><ImageSquare size={19} /><span><b>{t('项目缩略图')}</b>
      <small>{t('自动选择、固定图片与原有编号')}</small></span></span>
      <button type="button" className="button secondary" data-project-images-open onClick={openImages}>{t('管理…')}</button></div>
    <label className="setting-row starts-group"><span><Cpu size={19} /><span><b>{t('终端渲染')}</b>
      <small>{t('GPU 加速：用显卡绘制终端文字，助手工作时处理器占用低得多；如果终端显示异常，改用兼容模式')}</small></span></span>
      <Select label={t('终端渲染')} value={settings.terminalRenderer} onChange={value => update({ terminalRenderer: value as Settings['terminalRenderer'] })}
        options={[{ value: 'gpu', label: t('GPU 加速') }, { value: 'dom', label: t('兼容模式') }]} /></label>
    <label className="setting-row"><span><ArrowsOutSimple size={19} /><span><b>{t('界面动画')}</b><small>{t('窗口平滑放大；默认不受 Windows“动画效果”开关影响')}</small></span></span>
      <Select label={t('界面动画')} value={settings.focusAnimation} onChange={value => update({ focusAnimation: value as Settings['focusAnimation'] })}
        options={[{ value: 'smooth', label: t('开启') }, { value: 'system', label: t('跟随系统') }, { value: 'off', label: t('关') }]} /></label>
    <label className="setting-row"><span><TerminalIcon size={19} /><span><b>{t('终端字号')}</b><small>{t('全屏与网格共用字号')}</small></span></span>
      <Select label={t('终端字号')} value={String(settings.fontSize)} onChange={value => update({ fontSize: Number(value) })}
        options={[10, 11, 12, 13, 14, 16, 18, 20].map(n => ({ value: String(n), label: `${n} px` }))} /></label>
    <label className="setting-row"><span><TerminalIcon size={19} /><span><b>{t('终端字重')}</b><small>{t('文字偏细时可提高字重；不改变终端内容和字号')}</small></span></span>
      <Select label={t('终端字重')} value={String(settings.terminalFontWeight)}
        onChange={value => update({ terminalFontWeight: Number(value) as Settings['terminalFontWeight'] })}
        options={[{ value: '400', label: t('标准') }, { value: '500', label: t('中等') }, { value: '600', label: t('更醒目') }]} /></label>
    <TerminalFontSettings settings={settings} update={update} />
  </>;
}

// The terminal and editing page's rows.
function terminalRows({ settings, update, localShell }: PageProps & { localShell: Workspace['localShell'] }) {
  return <>
    {(localShell || !isMac) && <label className="setting-row">
      <span><TerminalIcon size={19} /><span><b>{t('终端')}</b><small>{t('新开或重启的本地终端使用；SSH 项目始终使用 Bash')}</small></span></span>
      <Select label={t('终端')} value={localShell ? localShell.kind : settings.shell} onChange={value => update({ shell: value as Settings['shell'] })} options={localShell
        ? [{ value: 'bash', label: 'Bash' }, { value: 'zsh', label: localShell.zsh ? 'zsh' : t('zsh（未安装）'), disabled: !localShell.zsh }]
        : [{ value: 'powershell', label: 'PowerShell' }, { value: 'cmd', label: t('命令提示符 (cmd)') }]} /></label>}
    <label className="setting-row"><span><ArrowCounterClockwise size={19} /><span><b>{t('启动时恢复工作')}</b>
      <small>{t('重新打开上次的项目，助手接着最近的对话；退出时没做完的任务等你点“接着做”')}</small></span></span>
      <input type="checkbox" checked={settings.restoreSessions} onChange={event => update({ restoreSessions: event.target.checked })} /></label>
    <label className="setting-row"><span><Monitor size={19} /><span><b>{t('关闭到托盘')}</b><small>{t('关闭窗口后，终端和任务继续运行')}</small></span></span>
      <input type="checkbox" checked={settings.closeToTray} onChange={e => update({ closeToTray: e.target.checked })} /></label>
    <label className="setting-row starts-group">
      <span><FloppyDisk size={19} /><span><b>{t('自动保存')}</b>
        <small>{t('停止输入约 1 秒后、切换文件或离开窗口时保存编辑中的文件；关闭后按 {key} 保存', { key: commandShortcut('S') })}</small>
      </span></span>
      <input type="checkbox" checked={settings.autoSave} onChange={event => update({ autoSave: event.target.checked })} />
    </label>
    <VoiceSettings settings={settings} update={update} />
  </>;
}

// A hidden page is never styled or laid out, so the first look at one did both for all its rows in the click's frame. Its first row shows at once and
// the others follow in the coming frames, as many in each as make up one frame's load; from then on the page shows whole. One left before its last row came starts over at the next look.
// The page the dialog opens on comes in the same way, behind the dialog's own fade: its words, shaped for the first time, held the click's frame for 20 ms.
// They start once the dialog is open, told by the function this returns. `whole`: the page shows whole at once.
// A page that is one block (更新与关于) shows its frame at once instead: its parts marked data-drawn-later have their room from the start and are drawn in turn.
function useRowsInTurn(pane: RefObject<HTMLDivElement | null>, page: string, whole: boolean) {
  const seen = useRef(new Set([page])), opening = useRef(!whole), begin = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const section = pane.current?.querySelector(`#settings-${page}`);
    const first = opening.current;
    opening.current = false;
    if (!section || seen.current.has(page) && !first) return;
    const [top, ...rest] = section.children as Iterable<HTMLElement>;
    const [rows, property, unseen] = rest.length ? [rest, 'display', 'none'] as const
      : [[...top?.querySelectorAll<HTMLElement>('[data-drawn-later]') ?? []], 'visibility', 'hidden'] as const;
    const show = (row: HTMLElement) => { row.style.removeProperty(property); };
    rows.forEach(row => { row.style[property] = unseen; });
    // On the page the dialog opens on most words are shaped for the first time: about three times the load.
    const load = property === 'display' ? (row: HTMLElement) => (first ? 3 : 1) * row.getElementsByTagName('*').length : undefined;
    let stop: (() => void) | undefined;
    const start = () => { begin.current = null; stop = spread(rows, show, { load, done: () => seen.current.add(page) }); };
    if (first) begin.current = start; else start();
    return () => { begin.current = null; stop?.(); rows.forEach(show); };
  }, [pane, page]);
  return begin;
}

// notice: the window's message, drawn in the dialog because all outside it is covered and inert.
export function SettingsDialog({ notice, settings, projects = [], projectId, uiZoom, localShell, agents, onAgents, initialSection, focusOnOpen = false, updates, onCheckUpdate,
  onInstallUpdate, onDownloadPage, onGuide, close, update: save, quit }: {
  notice?: ReactNode; localShell: Workspace['localShell']; agents: AgentsState | null; onAgents: (state: AgentsState) => void; initialSection: string; focusOnOpen?: boolean;
  projects?: Project[]; projectId?: string; uiZoom?: Workspace['uiZoom']; settings: Settings; close: () => void; update: Update; quit: () => void; onGuide: () => void;
  updates: AppUpdateState | null; onCheckUpdate: () => void; onInstallUpdate: () => void; onDownloadPage: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const { shown, update } = useSettingsShown(settings, save);
  const scrimPress = useRef(false);
  const [activeSection, setActiveSection] = useState(initialSection);
  const [projectImages, setProjectImages] = useState(false);
  // One category at a time: the sidebar chooses it and the pane beside it shows only that category.
  const sections = [
    { id: 'appearance', title: t('外观'), hint: t('语言、缩放与动画'), icon: <Palette size={16} /> },
    { id: 'terminal', title: t('终端与编辑'), hint: t('终端、会话恢复与编辑器'), icon: <TerminalIcon size={16} /> },
    { id: 'agents', title: t('编码助手'), hint: cliNames('and'), icon: <Robot size={16} /> },
    { id: 'runtime', title: t('运行方式'), hint: t('Claude 的 API 密钥与原生模式'), icon: <Cpu size={16} /> },
    { id: 'shortcuts', title: t('键盘快捷键'), hint: t('查看和修改快捷键'), icon: <Keyboard size={16} /> },
    { id: 'about', title: t('更新与关于'), hint: t('版本信息、应用更新与相关资源'), icon: <Info size={16} /> },
  ];
  const current = sections.find(section => section.id === activeSection) || sections[0];
  const choose = (id: string) => { setProjectImages(false); setActiveSection(id); pane.current?.scrollTo({ top: 0 }); };
  // A page opened to have one of its controls take the focus shows whole: a hidden control takes none.
  const showRows = useRowsInTurn(pane, current.id, focusOnOpen);
  // Built in the click's task and opened in one of its own right after: together they held one frame for some 35 ms. A page whose control takes the focus needs it open at once.
  useEffect(() => {
    if (focusOnOpen) return showModalHeld(dialog.current);
    let close: (() => void) | undefined;
    const timer = setTimeout(() => { close = showModalHeld(dialog.current); showRows.current?.(); });
    return () => { clearTimeout(timer); close?.(); };
  }, []);
  // Up, down, Home and End move between categories while the sidebar has focus.
  const navKeys = (event: React.KeyboardEvent) => {
    const index = sections.indexOf(current), moves: Record<string, number> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: sections.length - 1 };
    const target = moves[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = sections[(target + sections.length) % sections.length];
    choose(next.id); dialog.current?.querySelector<HTMLElement>(`[data-settings-tab="${next.id}"]`)?.focus();
  };
  // A switch changes only which page shows: each page kept mounted is built again only when what it shows changes, so React skips the
  // hidden ones. t() reads the language, so a page that takes no settings follows it; showImages only sets state, scrolls the pane and moves the focus.
  const language = settings.language, agentsShown = current.id === 'agents';
  // The button pressed goes out of sight with its page: the focus goes at once to the one that leads back.
  const showImages = (open: boolean) => {
    flushSync(() => setProjectImages(open));
    pane.current?.scrollTo({ top: 0 });
    pane.current?.querySelector<HTMLElement>(open ? '[data-project-images-back]' : '[data-project-images-open]')?.focus();
  };
  const appearance = useMemo(() => appearanceRows({ settings: shown, update, uiZoom, openImages: () => showImages(true) }), [shown, update, uiZoom]);
  const terminal = useMemo(() => terminalRows({ settings: shown, update, localShell }), [shown, update, localShell]);
  const agentsPage = useMemo(() => <AgentsSettings agents={agents} onChange={onAgents} visible={agentsShown} />, [agents, onAgents, agentsShown, language]);
  // The window gives new functions each time it is drawn; the page calls the newest ones and is not drawn again for them.
  const actions = useRef({ onCheckUpdate, onInstallUpdate, onDownloadPage });
  actions.current = { onCheckUpdate, onInstallUpdate, onDownloadPage };
  const { autoUpdate } = shown;
  const about = useMemo(() => <AboutSettings updates={updates} autoUpdate={autoUpdate} onAutoUpdate={autoUpdate => update({ autoUpdate })}
    onCheck={() => actions.current.onCheckUpdate()} onInstall={() => actions.current.onInstallUpdate()}
    onDownloadPage={() => actions.current.onDownloadPage()} />, [updates, autoUpdate, update, language]);
  const { claudePermissions, codexPermissions, agyPermissions, claudeBackgroundTasks } = shown;
  const runtime = useMemo(() => current.id === 'runtime' && <AgentRuntimeSettings projectId={projectId} focusOnOpen={focusOnOpen}
    codexPermissions={codexPermissions} onCodexPermissions={codexPermissions => update({ codexPermissions })}
    agyPermissions={agyPermissions} onAgyPermissions={agyPermissions => update({ agyPermissions })}
    claudePermissions={claudePermissions} onClaudePermissions={claudePermissions => update({ claudePermissions })}
    claudeBackgroundTasks={claudeBackgroundTasks} onClaudeBackgroundTasks={claudeBackgroundTasks => update({ claudeBackgroundTasks })} />,
  [current.id === 'runtime', projectId, focusOnOpen, codexPermissions, agyPermissions, claudePermissions, claudeBackgroundTasks, update, language]);
  const shortcuts = useMemo(() => current.id === 'shortcuts' && <ShortcutSettings settings={shown} update={update} />, [current.id === 'shortcuts', shown, update]);
  // React tells no blur for a field that goes with the dialog, and the text fields save as they are left.
  // A file picker given up inside the dialog sends its own cancel up here: only the dialog's own closes it.
  const cancel = (event?: React.SyntheticEvent) => { if (event && event.target !== event.currentTarget) return; dialog.current?.querySelector<HTMLElement>(':focus')?.blur(); close(); };
  // A drag over the window's edge ends in a click on the dialog itself, whichever end was inside: only one with both ends on the scrim closes.
  const onScrim = (event: React.MouseEvent) => event.target === event.currentTarget;
  return <dialog className="settings-dialog settings-paned" ref={dialog} onCancel={cancel} onMouseDown={event => { scrimPress.current = onScrim(event); }}
    onMouseUp={event => { scrimPress.current &&= onScrim(event); }} onClick={event => { if (scrimPress.current && onScrim(event)) close(); }}>
    <div className="settings-shell">
      <aside className="settings-sidebar">
        <div className="settings-brand"><h2>{t('工作台设置')}</h2></div>
        <nav className="settings-nav" aria-label={t('设置分类')} onKeyDown={navKeys}>{sections.map(section => <button type="button" key={section.id} data-settings-tab={section.id} aria-controls={section.id === 'appearance' && projectImages ? 'settings-project-images' : `settings-${section.id}`} aria-current={current.id === section.id ? 'page' : undefined} onClick={() => choose(section.id)}>{section.icon}<span>{section.title}</span></button>)}</nav>
        <div className="settings-sidebar-footer"><button className="text-button" onClick={onGuide}><BookOpen size={16} />{t('使用指南')}</button><button className="text-button danger-text" onClick={quit}><Power size={16} />{t('退出应用')}</button></div>
      </aside>
      <div className="settings-main">
        <header className="settings-main-head">
          <h3>{projectImages ? t('项目缩略图') : current.title}</h3>
          <p>{projectImages ? t('自动选择、固定图片与原有编号') : current.hint}</p>
          <button type="button" className="icon-button settings-close" aria-label={t('关闭设置')} title={t('关闭设置')} onClick={close}><X size={16} /></button>
        </header>
        <div className="settings-pane" ref={pane}>
      <section className="settings-section" id="settings-appearance" aria-label={t('外观')} hidden={current.id !== 'appearance' || projectImages}>{appearance}</section>
      <section className="settings-section" id="settings-project-images" aria-label={t('项目缩略图')} hidden={current.id !== 'appearance' || !projectImages}>
        {projectImages && <><button type="button" className="text-button" data-project-images-back onClick={() => showImages(false)}>
          <ArrowLeft size={16} />{t('返回外观')}</button><ProjectImagesSettings projects={projects} /></>}
      </section>
      <section className="settings-section" id="settings-terminal" aria-label={t('终端与编辑')} hidden={current.id !== 'terminal'}>{terminal}</section>
      <section className="settings-section" id="settings-agents" aria-label={t('编码助手')} hidden={!agentsShown}>{agentsPage}</section>
      {current.id === 'runtime' && <section className="settings-section" id="settings-runtime" aria-label={t('运行方式')}>{runtime}</section>}
      {shortcuts}
      <section className="settings-section" id="settings-about" aria-label={t('更新与关于')} hidden={current.id !== 'about'}>{about}</section>
        </div>
      </div>
    </div>
    {notice}
  </dialog>;
}
