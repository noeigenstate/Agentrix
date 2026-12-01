import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { MentionFile } from '../../shared/types';
import type { RoomMember } from '../../shared/room-types.ts';
import { t } from '../../shared/i18n';
import { insertMention, mentionToken } from './mention-tokens';
import { MAX_TARGETS, memberMatches, mentionTarget, requestedTargets, ROOM_MENTION_EVENT, roomTalk, splitTargets, withoutMention, type MentionRequest, type MentionTarget } from './room-mentions.ts';

export type MentionItem = { kind: 'member'; member: RoomMember; lead: boolean } | { kind: 'file'; file: MentionFile };
type Report = { readonly current: (message: string) => void };
const problem = (error: unknown) => String((error as Error)?.message || error);

// The team is read each time the list opens, so whether a member runs is current. Only a main that can also take the message lists it;
// a read that fails lists nobody. known: the team has been read for this list (or there is none to read).
function useTeam(open: boolean, projectId: string, terminalId: string, reportError: Report) {
  const [team, setTeam] = useState<{ key: string; members: RoomMember[] }>({ key: '', members: [] });
  const teamKey = open ? JSON.stringify([projectId, terminalId]) : '';
  const talk = roomTalk(), listed = !!(talk?.members && talk.send);
  useEffect(() => {
    if (!teamKey || !talk?.members || !listed) return;
    let active = true;
    const none = (message: string) => { if (active) { setTeam({ key: teamKey, members: [] }); reportError.current(message); } };
    void talk.members(projectId, terminalId).then(result => {
      if (!active) return;
      if (result.ok) setTeam({ key: teamKey, members: result.value }); else none(result.error);
    }).catch(error => none(problem(error)));
    return () => { active = false; };
  }, [teamKey, listed]);
  return { members: listed && team.key === teamKey ? team.members : [], known: !listed || team.key === teamKey };
}

// The project's files for "@…", 80 ms after the last key; searched only where the list holds no team.
function useFileSearch(key: string, search: boolean, projectId: string, query: string, reportError: Report) {
  const [results, setResults] = useState<{ key: string; files: MentionFile[]; loading: boolean }>({ key: '', files: [], loading: false });
  useEffect(() => {
    if (!search) return;
    let active = true;
    setResults({ key, files: [], loading: true });
    const timer = setTimeout(() => {
      void window.agentrix.findFiles(projectId, query).then(result => {
        if (!active) return;
        setResults({ key, files: result.ok ? result.value : [], loading: false });
        if (!result.ok) reportError.current(result.error);
      }).catch(error => {
        if (!active) return;
        setResults({ key, files: [], loading: false });
        reportError.current(problem(error));
      });
    }, 80);
    return () => { active = false; clearTimeout(timer); };
  }, [key, search, projectId, query]);
  return results;
}

// The team list beside the conversation marks members in this project's box (ROOM_MENTION_EVENT): clear drops every mark and shows the
// newest message, add and toggle read the team and change one mark (three at most, refused in the list's own words). The words in the
// box stay as they are, nothing is sent, and the box takes the focus.
function useMentionRequests({ projectId, terminalId, input, targets, onTargets, onError, reveal }: {
  projectId: string; terminalId: string; input: RefObject<HTMLTextAreaElement | null>; targets: readonly MentionTarget[];
  onTargets: (targets: MentionTarget[]) => void; onError: (message: string) => void; reveal?: () => void;
}) {
  const latest = useRef({ targets, onTargets, onError, reveal });
  latest.current = { targets, onTargets, onError, reveal };
  useEffect(() => {
    const page = globalThis.window;
    if (typeof page?.addEventListener !== 'function') return;
    let active = true;
    const take = (event: Event) => {
      const request = (event as CustomEvent<MentionRequest>).detail;
      if (request?.projectId !== projectId) return;
      if (request.action === 'clear') { latest.current.onTargets([]); input.current?.focus(); latest.current.reveal?.(); return; }
      const talk = roomTalk();
      if (!request.seat || !talk?.members || !talk.send) return;
      void talk.members(projectId, terminalId).then(result => {
        if (!active) return;
        if (!result.ok) { latest.current.onError(result.error); return; }
        const next = requestedTargets(latest.current.targets, result.value, request);
        if (next.full) latest.current.onError(t('一条消息最多 @ {count} 个角色', { count: MAX_TARGETS }));
        else if (next.targets !== latest.current.targets) latest.current.onTargets([...next.targets]);
        input.current?.focus();
      }).catch(error => { if (active) latest.current.onError(problem(error)); });
    };
    page.addEventListener(ROOM_MENTION_EVENT, take);
    return () => { active = false; page.removeEventListener(ROOM_MENTION_EVENT, take); };
  }, [projectId, terminalId]);
}

// targets: the members the message box has marked; onTargets changes them (a pick adds one, Backspace at the start of the box takes the last).
// Where the project has a team, "@" lists only its members and searches no file; reveal shows the newest message.
export function useMentions({ projectId, terminalId, draft, input, disabled, edit, onError, targets, onTargets, reveal }: {
  projectId: string; terminalId: string; draft: string; input: RefObject<HTMLTextAreaElement | null>; disabled: boolean;
  edit: (draft: string) => void; onError: (message: string) => void; targets: readonly MentionTarget[]; onTargets: (targets: MentionTarget[]) => void;
  reveal?: () => void;
}) {
  const [position, setPosition] = useState({ start: 0, end: 0 });
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [selection, setSelection] = useState(0);
  const [folder, setFolder] = useState<{ projectId: string; start: number; prefix: string } | null>(null);
  const instance = useId();
  const pendingCaret = useRef<number | null>(null), reportError = useRef(onError);
  reportError.current = onError;
  useMentionRequests({ projectId, terminalId, input, targets, onTargets, onError, reveal });
  const trackCaret = () => {
    const node = input.current;
    if (node) setPosition(current => current.start === node.selectionStart && current.end === node.selectionEnd ? current : { start: node.selectionStart, end: node.selectionEnd });
  };
  useLayoutEffect(() => {
    if (pendingCaret.current !== null) { input.current?.setSelectionRange(pendingCaret.current, pendingCaret.current); pendingCaret.current = null; }
    trackCaret();
  });
  const token = disabled ? null : mentionToken(draft, position.start, position.end);
  const key = token ? JSON.stringify([projectId, token.start, token.end, token.query]) : '';
  const listing = !!key && dismissed !== key;
  const query = token?.query ?? '';
  useEffect(() => { if (dismissed !== key) setDismissed(null); }, [key, dismissed]);
  useEffect(() => { setSelection(0); }, [key, listing]);
  const team = useTeam(listing, projectId, terminalId, reportError), room = team.members.length > 0;
  const searchesFiles = listing && team.known && !room;
  const results = useFileSearch(key, searchesFiles, projectId, query, reportError);
  const prefix = folder?.projectId === projectId && folder.start === token?.start && query.startsWith(folder.prefix) ? folder.prefix.toLowerCase() : '';
  const files = useMemo(() => searchesFiles && results.key === key ? results.files.filter(file => !prefix || file.path.toLowerCase().startsWith(prefix)) : [],
    [searchesFiles, results, key, prefix]);
  const items = useMemo<MentionItem[]>(() => [
    ...(listing ? memberMatches(team.members, query, targets) : []).map(match => ({ kind: 'member' as const, ...match })),
    ...files.map(file => ({ kind: 'file' as const, file })),
  ], [listing, team.members, query, targets, files]);
  // The list is open with members to pick or files being searched: a team with nobody to match (or still being read) draws nothing, and Enter
  // sends the words as they are.
  const open = listing && (items.length > 0 || searchesFiles);
  const full = targets.length >= MAX_TARGETS;
  const loading = searchesFiles && (results.key !== key || results.loading);
  const listId = `reading-mentions-${instance}`;
  const optionId = (index: number) => `${listId}-${index}`;
  useEffect(() => { if (open) input.current?.parentElement?.querySelector(`[id="${optionId(selection)}"]`)?.scrollIntoView({ block: 'nearest' }); }, [open, selection, items]);
  // A member, the lead included, leaves the "@…" word out of the words and becomes a mark; a fourth is none.
  const complete = (item: MentionItem) => {
    if (!token) return;
    if (item.kind === 'member' && full) return;
    const next = item.kind === 'file' ? insertMention(draft, token, item.file) : withoutMention(draft, token);
    setFolder(item.kind === 'file' && item.file.kind === 'dir' ? { projectId, start: token.start, prefix: item.file.path + '/' } : null);
    if (item.kind === 'member') onTargets([...targets, mentionTarget(item)]);
    pendingCaret.current = next.caret; setDismissed(null); edit(next.draft); input.current?.focus();
  };
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return false;
    const node = input.current;
    if (event.key === 'Backspace' && targets.length && node && node.selectionStart === 0 && node.selectionEnd === 0) {
      event.preventDefault(); onTargets(targets.slice(0, -1)); return true;
    }
    if (!open) return false;
    if (event.key === 'Escape') { event.preventDefault(); setDismissed(key); return true; }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      if (items.length) setSelection(index => (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length);
      return true;
    }
    if ((event.key === 'Tab' || event.key === 'Enter') && !event.shiftKey) {
      event.preventDefault(); if (items[selection]) complete(items[selection]); return true;
    }
    return false;
  };
  // addressed: whether the lead is marked, and the marked roles main's room takes (it refuses the lead's seat).
  return { open, items, files, full, loading, searchesFiles, query, selection, listId, optionId, complete, keys, trackCaret, addressed: splitTargets(targets) };
}
