import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { MentionFile } from '../../shared/types';
import type { RoomMember } from '../../shared/room-types.ts';
import { insertMention, mentionToken } from './mention-tokens';
import { MAX_TARGETS, memberMatches, roomTalk, withoutMention } from './room-mentions.ts';

export type MentionItem = { kind: 'member'; member: RoomMember; lead: boolean } | { kind: 'file'; file: MentionFile };

// targets: the members the message box has marked; onTargets changes them (a pick adds one, Backspace at the start of the box takes the last).
export function useMentions({ projectId, terminalId, draft, input, disabled, edit, onError, targets, onTargets }: {
  projectId: string; terminalId: string; draft: string; input: RefObject<HTMLTextAreaElement | null>; disabled: boolean;
  edit: (draft: string) => void; onError: (message: string) => void; targets: readonly RoomMember[]; onTargets: (targets: RoomMember[]) => void;
}) {
  const [position, setPosition] = useState({ start: 0, end: 0 });
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [results, setResults] = useState<{ key: string; files: MentionFile[]; loading: boolean }>({ key: '', files: [], loading: false });
  const [team, setTeam] = useState<{ key: string; members: RoomMember[] }>({ key: '', members: [] });
  const [selection, setSelection] = useState(0);
  const [folder, setFolder] = useState<{ projectId: string; start: number; prefix: string } | null>(null);
  const instance = useId();
  const pendingCaret = useRef<number | null>(null), reportError = useRef(onError);
  reportError.current = onError;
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
  const open = !!key && dismissed !== key;
  const query = token?.query ?? '';
  useEffect(() => { if (dismissed !== key) setDismissed(null); }, [key, dismissed]);
  useEffect(() => {
    setSelection(0);
    if (!open) return;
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
        reportError.current(String(error?.message || error));
      });
    }, 80);
    return () => { active = false; clearTimeout(timer); };
  }, [key, open, projectId, query]);
  // The team is read each time the list opens, so whether a member runs is current. Only a main that can also take the message lists it.
  const teamKey = open ? JSON.stringify([projectId, terminalId]) : '';
  useEffect(() => {
    const talk = roomTalk();
    if (!teamKey || !talk?.members || !talk.send) return;
    let active = true;
    void talk.members(projectId, terminalId).then(result => {
      if (!active) return;
      if (result.ok) setTeam({ key: teamKey, members: result.value }); else reportError.current(result.error);
    }).catch(error => { if (active) reportError.current(String(error?.message || error)); });
    return () => { active = false; };
  }, [teamKey]);
  const prefix = folder?.projectId === projectId && folder.start === token?.start && query.startsWith(folder.prefix) ? folder.prefix.toLowerCase() : '';
  const files = useMemo(() => results.key === key ? results.files.filter(file => !prefix || file.path.toLowerCase().startsWith(prefix)) : [], [results, key, prefix]);
  const items = useMemo<MentionItem[]>(() => [
    ...(open && team.key === teamKey ? memberMatches(team.members, query, targets) : []).map(match => ({ kind: 'member' as const, ...match })),
    ...files.map(file => ({ kind: 'file' as const, file })),
  ], [open, team, teamKey, query, targets, files]);
  const full = targets.length >= MAX_TARGETS;
  const loading = open && (results.key !== key || results.loading);
  const listId = `reading-mentions-${instance}`;
  const optionId = (index: number) => `${listId}-${index}`;
  useEffect(() => { if (open) input.current?.parentElement?.querySelector(`[id="${optionId(selection)}"]`)?.scrollIntoView({ block: 'nearest' }); }, [open, selection, items]);
  // A member leaves the "@…" word out of the words and becomes a mark; the lead is no mark (@ the lead is @ nobody), and a fourth is none.
  const complete = (item: MentionItem) => {
    if (!token) return;
    if (item.kind === 'member' && !item.lead && full) return;
    const next = item.kind === 'file' ? insertMention(draft, token, item.file) : withoutMention(draft, token);
    setFolder(item.kind === 'file' && item.file.kind === 'dir' ? { projectId, start: token.start, prefix: item.file.path + '/' } : null);
    if (item.kind === 'member' && !item.lead) onTargets([...targets, item.member]);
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
  return { open, items, files, full, loading, query, selection, listId, optionId, complete, keys, trackCaret };
}
