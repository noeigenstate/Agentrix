import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { MentionFile } from '../../shared/types';
import { conversationIn, type RoomMember } from '../../shared/room-types.ts';
import { t } from '../../shared/i18n';
import { onWorkspaceGone } from '../../shared/workspace-gone.ts';
import { insertMention, mentionToken } from './mention-tokens';
import { memberMatches, mentionTarget, requestedTargets, ROOM_MENTION_EVENT, roomTalk, splitTargets, withoutMention, type MentionRequest, type MentionTarget } from './room-mentions.ts';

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

// When the owner was last in each terminal's message box, kept past its view: the box of the session a switch began goes on from the one before.
const lastIn = new Map<string, number>();
// A request reaches every box on screen of its project in turn; the one the owner was last in (the first, when none was used) takes it once all have heard it.
type Heard = Event & { box?: { at: number } };

// The team list beside the conversation marks members in one box of its project (ROOM_MENTION_EVENT): clear drops every mark and shows the
// newest message, add and toggle read the team and change one mark (any number of members). The words in the box stay as they are,
// nothing is sent, and the box takes the focus. The mark goes to the draft the owner asked for it on, also when the team comes after the box
// holds another draft or this view is gone. A clear of that draft before the team comes voids it, and so does the end of the conversation it was
// asked in; a mark voided changes nothing, the focus included.
// holdTargets: the draft the box holds now, what changes that one's marks later wherever it is by then (mark), and whether it still is anywhere (held).
type HoldTargets = () => { draft: string; mark: (change: (targets: readonly MentionTarget[]) => readonly MentionTarget[]) => void; held: () => boolean };
// The marks asked for that wait for the team, each with its terminal, its draft and the conversation it was asked in: kept past a view, as the drafts
// are, and let go of once the team comes, once voided, and once its terminal closes or its draft is gone.
type Asked = { terminalId: string; draft: string; conversation: number; held: () => boolean };
const waiting = new Set<Asked>();
const letGo = (gone: (asked: Asked) => boolean) => waiting.forEach(asked => { if (gone(asked)) waiting.delete(asked); });
onWorkspaceGone(({ terminalIds }) => {
  terminalIds.forEach(id => lastIn.delete(id));
  letGo(asked => terminalIds.includes(asked.terminalId));
});
function useMentionRequests({ projectId, terminalId, input, holdTargets, onError, reveal }: {
  projectId: string; terminalId: string; input: RefObject<HTMLTextAreaElement | null>; holdTargets: HoldTargets;
  onError: (message: string) => void; reveal?: () => void;
}) {
  const latest = useRef({ holdTargets, onError, reveal });
  latest.current = { holdTargets, onError, reveal };
  useEffect(() => {
    const page = globalThis.window;
    if (typeof page?.addEventListener !== 'function') return;
    let active = true;
    const hear = (event: Heard) => {
      const request = (event as CustomEvent<MentionRequest>).detail, mine = { at: lastIn.get(terminalId) ?? 0 };
      if (request?.projectId !== projectId) return;
      if (!event.box || event.box.at < mine.at) event.box = mine;
      queueMicrotask(() => { if (active && event.box === mine) take(request); });
    };
    const take = (request: MentionRequest) => {
      if (request.action === 'clear') {
        const { draft, mark } = latest.current.holdTargets();
        letGo(asked => asked.draft === draft);
        mark(() => []); input.current?.focus(); latest.current.reveal?.(); return;
      }
      const talk = roomTalk();
      if (!request.seat || !talk?.members || !talk.send) return;
      const { draft, mark, held } = latest.current.holdTargets(), asked = { terminalId, draft, conversation: conversationIn(terminalId), held };
      waiting.add(asked);
      const kept = () => waiting.delete(asked) && conversationIn(terminalId) === asked.conversation;
      void talk.members(projectId, terminalId).then(result => {
        if (!kept()) return;
        if (result.ok) mark(targets => requestedTargets(targets, result.value, request));
        if (!active) return;
        if (!result.ok) { latest.current.onError(result.error); return; }
        input.current?.focus();
      }).catch(error => { if (kept() && active) latest.current.onError(problem(error)); });
    };
    page.addEventListener(ROOM_MENTION_EVENT, hear);
    return () => { active = false; page.removeEventListener(ROOM_MENTION_EVENT, hear); };
  }, [projectId, terminalId]);
  // A draft gone (sent, or settled away) lets go of the marks that wait for it, at the next commit of a box of its terminal.
  useEffect(() => letGo(asked => asked.terminalId === terminalId && !asked.held()));
}

// targets: the members the message box has marked; onTargets changes them (a pick adds one, Backspace at the start of the box takes the last);
// holdTargets names the draft the box holds now and gives what changes the marks of that one later (mark), wherever it is by then.
// Where the project has a team, "@" lists only its members and searches no file; reveal shows the newest message.
export function useMentions({ projectId, terminalId, draft, input, disabled, edit, onError, targets, onTargets, holdTargets, reveal }: {
  projectId: string; terminalId: string; draft: string; input: RefObject<HTMLTextAreaElement | null>; disabled: boolean;
  edit: (draft: string) => void; onError: (message: string) => void; targets: readonly MentionTarget[]; onTargets: (targets: MentionTarget[]) => void;
  holdTargets: HoldTargets; reveal?: () => void;
}) {
  const [position, setPosition] = useState({ start: 0, end: 0 });
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [selection, setSelection] = useState(0);
  const [folder, setFolder] = useState<{ projectId: string; start: number; prefix: string } | null>(null);
  const instance = useId();
  const pendingCaret = useRef<number | null>(null), reportError = useRef(onError);
  reportError.current = onError;
  useMentionRequests({ projectId, terminalId, input, holdTargets, onError, reveal });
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
    ...(listing ? memberMatches(team.members, query, targets, t) : []).map(match => ({ kind: 'member' as const, ...match })),
    ...files.map(file => ({ kind: 'file' as const, file })),
  ], [listing, team.members, query, targets, files]);
  // The list is open with members to pick or files being searched: a team with nobody to match (or still being read) draws nothing, and Enter
  // sends the words as they are.
  const open = listing && (items.length > 0 || searchesFiles);
  const loading = searchesFiles && (results.key !== key || results.loading);
  const listId = `reading-mentions-${instance}`;
  const optionId = (index: number) => `${listId}-${index}`;
  useEffect(() => { if (open) input.current?.parentElement?.querySelector(`[id="${optionId(selection)}"]`)?.scrollIntoView({ block: 'nearest' }); }, [open, selection, items]);
  // A member, the lead included, leaves the "@…" word out of the words and becomes a mark, however many are marked already.
  const complete = (item: MentionItem) => {
    if (!token) return;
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
  // addressed: whether the lead is marked, and the marked roles main's room takes (it refuses the lead's seat); focused: the box took the focus;
  // readTeam: the members as they are now, null when they cannot be read (the reason is reported).
  const focused = () => { lastIn.set(terminalId, performance.now()); };
  const readTeam = async () => {
    const result = await roomTalk()?.members?.(projectId, terminalId).catch(error => ({ ok: false as const, error: problem(error) }));
    if (result && !result.ok) reportError.current(result.error);
    return result?.ok ? result.value : null;
  };
  return { open, items, files, loading, searchesFiles, query, selection, listId, optionId, complete, keys, trackCaret, focused, readTeam, addressed: splitTargets(targets) };
}
