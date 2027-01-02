import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type KeyboardEvent } from 'react';
import { GearSix } from '@phosphor-icons/react';
import type { Project, ProjectTerminal, SeatsInfo } from '../../shared/types';
import { currentLanguage, t } from '../../shared/i18n';
import { paneOf } from '../../shared/position-panes.ts';
import { askingPanes } from '../../shared/wait-words.ts';
import { useNativeValue } from '../native-session/native-store.ts';
import { setActiveTerminal, showPosition } from '../terminal/active-terminal';
import { useProjectUsage, type Installations } from './ApiUsage';
import { openMemberWindow } from './member-window.ts';
import { followSeats } from './routing-store.ts';
import { followUnsaved, unsavedOf } from './seats-draft.ts';
import { useStuckDialog } from './StuckDialog';
import { callSources, getSplits, projectCalls } from './subagent-splits.ts';
import { directoryMembers, isUnread, markSeen, memberRequest, teamRoles, useSeenVersion, watchedSince } from './team-directory.ts';
import { leadOf, leadPeople, memberPeople, requestWords, teamWork } from './team-work.ts';
import type { FocusAsk, TeamSettings } from './TeamSettings';
import { TeamWorkList, useKept } from './TeamWork';
import { UsageFoot } from './UsageFoot';
import './team-column.css';
import './team-work.css';

// The right column of a project: its team at work, the usage at the foot, and the settings behind a button.

// work: the project's tasks, which tell a question that belongs to one.
type ColumnProps = {
  projectId: string; terminal: ProjectTerminal; terminals: readonly ProjectTerminal[]; work?: Project['work']; installations?: Installations | null; onError: (message: string) => void;
};

// The team as the conversation in use runs it, read again for a new session of it; of a split, the whole team, which the Researcher's own answer does not hold.
// A read that fails keeps the team shown, never that of another conversation.
function useTeam(projectId: string, terminalId: string | null, sessionId: string | null) {
  const [info, setInfo] = useState<SeatsInfo | null>(null), [failed, setFailed] = useState(false), shown = useRef(terminalId);
  useEffect(() => followSeats(projectId, terminalId, (next, ok) => {
    if (ok && next) setInfo(next); else if (shown.current !== terminalId) setInfo(null);
    shown.current = terminalId;
    setFailed(!ok || !next);
  }), [projectId, terminalId, sessionId]);
  return { info, failed: failed && !info };
}

// Draws the column again as a member's window, or its card on the left, marks what the member handed back read.
function SeenFollower({ onSeen }: { onSeen: (version: number) => void }) {
  const version = useSeenVersion();
  useEffect(() => onSeen(version), [version, onSeen]);
  return null;
}

function useWork({ projectId, terminal, terminals, work: tasks }: ColumnProps) {
  const researcher = paneOf(projectId, 'researcher'), manager = paneOf(projectId, 'manager'), panes = researcher && manager ? { researcher, manager } : null;
  const { info, failed } = useTeam(projectId, panes ? null : terminal.id, panes ? null : terminal.sessionId);
  const asking = useNativeValue(all => askingPanes(terminals, all)), asked = useNativeValue(all => requestWords(terminals, all, t));
  const { groups, recent } = projectCalls(callSources(terminals), getSplits(), Date.now());
  // What ended since the owner last looked is unread until it is opened, as on the left.
  watchedSince(projectId);
  // Without conductor mode the lead works alone.
  const members = !info?.conductor && !panes ? []
    : directoryMembers({ roles: teamRoles(info), active: groups.flatMap(group => group.rows), finished: recent.map(({ call }) => call), t,
      unread: (seat, row) => isUnread(projectId, seat, row) });
  const work = useKept(info && teamWork([...leadPeople({ info, terminal, terminals, panes, work: tasks, asking, asked, t }), ...memberPeople(members, { split: !!panes, t })]));
  const stuck = useStuckDialog(projectId, members);
  // A lead's row leads to its conversation, a stuck member's to what the owner can do about it, any other's to its window.
  const show = (id: string, button: HTMLElement) => {
    const person = work && Object.values(work).flat().find(one => one.id === id), member = members.find(({ seat }) => seat === id);
    if (person?.lead) { if (person.lead !== 'only') showPosition(projectId, person.lead); else if (person.terminal) setActiveTerminal(projectId, person.terminal); return; }
    if (!member) return;
    const request = memberRequest(projectId, member, button);
    markSeen(projectId, member);
    if (member.status === 'stuck') stuck.open(member, button); else openMemberWindow(request);
  };
  return { info, failed, work, show, dialog: stuck.dialog };
}

// The settings open from a button, which takes the focus back.
function useSettings() {
  const [asked, setAsked] = useState<FocusAsk | null>(null), opener = useRef<HTMLElement | null>(null), button = useRef<HTMLButtonElement>(null);
  const open = (usage: boolean, from: HTMLElement | null) => { opener.current = from; setAsked({ usage }); };
  const close = () => { setAsked(null); (opener.current ?? button.current)?.focus({ preventScroll: true }); };
  return { asked, button, open, close, toggle: () => asked ? close() : open(false, button.current),
    onKeyDown: (event: KeyboardEvent) => { if (asked && event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); close(); } } };
}

// Their code, which holds the team window's, comes as they first open; the window's is loaded ahead (SeatsHost).
let loaded: typeof TeamSettings | null = null;
function SettingsLater(props: ComponentProps<typeof TeamSettings>) {
  const [Settings, setSettings] = useState(() => loaded), { onError } = props;
  useEffect(() => {
    if (Settings) return;
    let live = true;
    import('./TeamSettings').then(module => { loaded = module.TeamSettings; if (live) setSettings(() => loaded); }, (error: unknown) => { if (live) onError(String(error)); });
    return () => { live = false; };
  }, [Settings, onError]);
  return Settings ? <Settings {...props} /> : null;
}

export function TeamColumn(props: ColumnProps) {
  const { projectId, terminals, installations, onError } = props, lastLead = useRef<string | null>(null);
  const terminal = leadOf(props.terminal, terminals, lastLead.current), { info, failed, work, show, dialog } = useWork({ ...props, terminal });
  if (!terminal.ownerShell) lastLead.current = terminal.id;
  const settings = useSettings(), [, setSeen] = useState(0);
  const read = useProjectUsage(projectId), busy = useKept(work ? Object.values(work).flat().filter(person => person.busy).map(({ id }) => id) : []), language = currentLanguage();
  const latest = useRef({ show, settings });
  latest.current = { show, settings };
  const onShow = useCallback((id: string, button: HTMLElement) => latest.current.show(id, button), []);
  const onUsage = useCallback((button: HTMLElement) => latest.current.settings.open(true, button), []);
  const unsaved = useSyncExternalStore(followUnsaved, () => unsavedOf(projectId), () => 0), file = info?.routing?.state;
  const waits = [unsaved > 0 && (unsaved === 1 ? t('1 处改动未保存') : t('{count} 处改动未保存', { count: unsaved })), (file === 'pending' || file === 'invalid') && t('路由文件待确认')]
    .filter(Boolean).join(' · ');
  return <div className="team-column" onKeyDown={settings.onKeyDown}>
    <div className="team-head"><h3>{t('团队')}</h3>
      <button ref={settings.button} type="button" className="team-settings-button" aria-haspopup="dialog" aria-expanded={!!settings.asked} title={waits || undefined}
        aria-label={waits ? `${t('设置')} · ${waits}` : undefined} onClick={settings.toggle}><GearSix size={16} aria-hidden="true" />{t('设置')}
        {waits && <i className="team-settings-dot" aria-hidden="true" />}</button></div>
    <div className="team-pane-list" role="region" aria-label={t('团队')} tabIndex={0}>
      {work ? <TeamWorkList work={work} onShow={onShow} language={language} /> : failed && <p className="activity-empty" role="status">{t('无法读取模型路由状态')}</p>}</div>
    <UsageFoot read={read} terminal={terminal} terminals={terminals} info={info} installations={installations} open={!!settings.asked} onOpen={onUsage} />
    {settings.asked && <SettingsLater projectId={projectId} onError={onError} busy={busy} language={language} focus={settings.asked} onClose={settings.close}
      usage={{ read, terminal, terminals, projectId, installations }} />}
    {dialog}
    <SeenFollower onSeen={setSeen} />
  </div>;
}
