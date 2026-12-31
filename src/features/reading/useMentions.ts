import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { MentionFile } from '../../shared/types';
import { CONVERSATION_LEFT, conversationIn, knowTeam, type RoomMember, type RoomTalkApi } from '../../shared/room-types.ts';
import { t } from '../../shared/i18n';
import { onWorkspaceGone, terminalGone } from '../../shared/workspace-gone.ts';
import { insertMention, mentionHighlights, mentionToken } from './mention-tokens';
import { copiesOf, memberLabel, memberMatches, mentionTarget, requestedTargets, ROOM_MENTION_EVENT, roomTalk, splitTargets, withoutMention,
  type MemberMatch, type MentionRequest, type MentionTarget } from './room-mentions.ts';

export type MentionItem = { kind: 'member' } & MemberMatch | { kind: 'file'; file: MentionFile };
const itemId = (item: MentionItem) => item.kind === 'file' ? item.file.path : `@${item.member.seat}`;
type Report = { readonly current: (message: string) => void };
const NOBODY: readonly RoomMember[] = [];
const problem = (error: unknown) => String((error as Error)?.message || error);

// Each terminal's team as main told it last, shown at once while it is read again, and its newest read: only that one's answer changes the team kept,
// and a read overtaken by a newer one answers with that one's. Another conversation begins with neither.
type TeamRead = Awaited<ReturnType<RoomTalkApi['members']>>;
const teams = new Map<string, readonly RoomMember[]>(), reads = new Map<string, Promise<TeamRead>>();
const forgetTeam = (terminalId: string) => { teams.delete(terminalId); reads.delete(terminalId); };
const leave = (event: Event) => forgetTeam((event as CustomEvent<{ terminalId: string }>).detail.terminalId);
function readMembers(projectId: string, terminalId: string): Promise<TeamRead> {
  // Adding the same listener again adds nothing.
  globalThis.window?.addEventListener?.(CONVERSATION_LEFT, leave);
  const reading: Promise<TeamRead> = roomTalk()!.members!(projectId, terminalId).catch(error => ({ ok: false as const, error: problem(error) })).then(result => {
    const newest = reads.get(terminalId);
    if (newest !== reading) return newest ?? result;
    // Whose run each copy is, before anything names the run by the member alone.
    if (result.ok) knowTeam(result.value.flatMap(copiesOf));
    if (!result.ok) teams.delete(terminalId); else if (!terminalGone(terminalId)) teams.set(terminalId, result.value);
    // The marks of this conversation that wait for an older read hear this one: theirs may never answer.
    waiting.forEach(asked => { if (asked.terminalId === terminalId && asked.conversation === conversationIn(terminalId)) asked.hear?.(result); });
    return result;
  });
  reads.set(terminalId, reading);
  return reading;
}
const listsTeam = () => { const talk = roomTalk(); return !!(talk?.members && talk.send); };

// The team is read each time the list opens, so whether a member runs is current; until the answer the list shows the team as last told. Only a main
// that can also take the message lists it; a read that fails lists nobody. known: the team has been read for this terminal (or there is none to read).
// It is read once ahead, in an idle moment after the box opens, so the first list and the first mark need not wait either.
function useTeam(open: boolean, projectId: string, terminalId: string, reportError: Report) {
  const [read, setRead] = useState<{ key: string; members: readonly RoomMember[] }>({ key: '', members: NOBODY });
  const key = JSON.stringify([projectId, terminalId, conversationIn(terminalId)]), listed = listsTeam();
  useEffect(() => {
    if (!listed || teams.has(terminalId) || typeof requestIdleCallback !== 'function') return;
    const idle = requestIdleCallback(() => void readMembers(projectId, terminalId));
    return () => cancelIdleCallback(idle);
  }, [key, listed]);
  useEffect(() => {
    if (!open || !listed) return;
    let active = true;
    void readMembers(projectId, terminalId).then(result => {
      if (!active) return;
      setRead({ key, members: result.ok ? result.value : NOBODY });
      if (!result.ok) reportError.current(result.error);
    });
    return () => { active = false; };
  }, [key, open, listed]);
  const members = teams.get(terminalId) ?? (read.key === key ? read.members : null);
  return { members: listed && members || NOBODY, known: !listed || members !== null };
}

// The project's files for "@…", searched only where the list holds no team, one search at a time: what is typed meanwhile is searched once the one in
// hand answers, so no key waits for a timer and main never has a queue of them. Until then the last answer stays, narrowed to what still matches, or whole
// when nothing in it does (stale: nothing in it is what the owner typed, so the keys stay the box's). It is kept while no list is open too: a draft made
// shorter has no token for the one render before its caret is read.
type Wanted = { projectId: string; query: string };
function useFileSearch(search: boolean, projectId: string, query: string, reportError: Report) {
  const [found, setFound] = useState<Wanted & { files: MentionFile[] } | null>(null);
  const wanted = useRef<Wanted | null>(null), searching = useRef(false);
  useEffect(() => {
    wanted.current = search ? { projectId, query } : null;
    if (!search || searching.current) return;
    searching.current = true;
    void (async () => {
      for (let asked: Wanted | null = wanted.current; asked;) {
        const { projectId: project, query: words } = asked;
        const result = await window.agentrix.findFiles(project, words).catch(error => ({ ok: false as const, error: problem(error) }));
        const next: Wanted | null = wanted.current, last = next === asked;
        if (next?.projectId === project && (result.ok || last)) setFound({ ...asked, files: result.ok ? result.value : [] });
        if (last && !result.ok) reportError.current(result.error);
        asked = last ? null : next;
      }
      searching.current = false;
    })();
  }, [search, projectId, query]);
  useEffect(() => () => { wanted.current = null; }, []);
  return useMemo(() => {
    const kept = search && found?.projectId === projectId ? found : null, loading = search && kept?.query !== query;
    const near = !kept ? [] : loading && query ? kept.files.filter(file => mentionHighlights(file.path, query).length > 0) : kept.files;
    const stale = !!kept?.files.length && !near.length;
    return { files: stale ? kept.files : near, stale, loading };
  }, [search, found, projectId, query]);
}

// When the owner was last in each terminal's message box, kept past its view: the box of the session a switch began goes on from the one before.
const lastIn = new Map<string, number>();
// A request reaches every box on screen of its project in turn; the one the owner was last in (the first, when none was used) takes it once all have heard it.
type Heard = Event & { box?: { at: number } };

// The team list beside the conversation marks members in one box of its project (ROOM_MENTION_EVENT): clear drops every mark and shows the
// newest message, add and toggle change one mark (any number of members) at once by the team as last told; the team is then read again, and a mark
// it does not bear out is taken back with the reason. With no team told yet the mark waits for it. The words in the box stay as they are,
// nothing is sent, and the box takes the focus. The mark goes to the draft the owner asked for it on, also when the team comes after the box
// holds another draft or this view is gone. A clear of that draft before the team comes voids it, and so does the end of the conversation it was
// asked in; a mark voided changes nothing, the focus included.
// holdTargets: the draft the box holds now, what changes that one's marks later wherever it is by then (mark), whether it still is anywhere (held), and
// what is called once a mark was taken back from it, for a draft that is again what it was (restore).
type HoldTargets = () => { draft: string; mark: (change: (targets: readonly MentionTarget[]) => readonly MentionTarget[]) => void; held: () => boolean; restore?: () => void };
// The marks asked for that wait for the team, each with its terminal, its draft and the conversation it was asked in: kept past a view, as the drafts
// are, and let go of once the team comes, once voided, and once its terminal closes or its draft is gone.
// seat, proof: one shown already by the team as last told, and whether main bears it out. hear: takes the team, from its own read or a newer one of its conversation.
type Asked = { terminalId: string; draft: string; conversation: number; held: () => boolean; seat?: string; proof?: Promise<boolean>; hear?: (result: TeamRead) => void };
const waiting = new Set<Asked>();
// Waits for the team: the first answer of the read asked for and of any newer one in the same conversation counts.
function awaitTeam(asked: Asked, reading: Promise<TeamRead>) {
  const answer = new Promise<TeamRead>(resolve => { asked.hear = resolve; });
  waiting.add(asked); void reading.then(asked.hear);
  return answer;
}
const settled = (asked: Asked) => waiting.delete(asked) && conversationIn(asked.terminalId) === asked.conversation;
// A mark shown before main answered is made anew from the answer, or taken back with the reason. One voided meanwhile is left as it is.
// of: the member a copy the owner chose belongs to; the mark stays that copy's, also when it ended meanwhile, as an ended member's mark does.
function prove(terminalId: string, seat: string, { draft, mark, held, restore }: ReturnType<HoldTargets>, reading: Promise<TeamRead>, report: (message: string) => void, of?: string) {
  const asked: Asked = { terminalId, draft, conversation: conversationIn(terminalId), held, seat };
  asked.proof = awaitTeam(asked, reading).then(result => {
    if (!settled(asked)) return false;
    const at = result.ok ? result.value.findIndex(member => member.seat === (of ?? seat)) : -1;
    if (result.ok && at >= 0) {
      const now = mentionTarget({ member: result.value[at], lead: at === 0 });
      if (!of) mark(targets => targets.map(target => target.seat === seat && !target.copy ? now : target));
      return true;
    }
    let dropped: MentionTarget | undefined;
    mark(targets => { dropped = targets.find(target => target.seat === seat); return dropped ? targets.filter(target => target.seat !== seat) : targets; });
    if (dropped) { restore?.(); report(result.ok ? t('{name} 已从团队移除或停用，已取消 @。', { name: memberLabel(dropped, t) }) : result.error); }
    return !dropped;
  });
}
const letGo = (gone: (asked: Asked) => boolean) => waiting.forEach(asked => { if (gone(asked)) waiting.delete(asked); });
onWorkspaceGone(({ terminalIds }) => {
  terminalIds.forEach(id => { lastIn.delete(id); forgetTeam(id); });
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
      const { seat } = request;
      if (!seat || !listsTeam()) return;
      const box = latest.current.holdTargets(), { draft, mark, held } = box, team = teams.get(terminalId) ?? NOBODY;
      const report = (message: string) => { if (active) latest.current.onError(message); };
      if (team.some(member => member.seat === seat)) {
        let added = false;
        mark(targets => { const next = requestedTargets(targets, team, request); added = next.length > targets.length; return next; });
        input.current?.focus();
        if (added) prove(terminalId, seat, box, readMembers(projectId, terminalId), report);
        return;
      }
      const asked: Asked = { terminalId, draft, conversation: conversationIn(terminalId), held };
      void awaitTeam(asked, readMembers(projectId, terminalId)).then(result => {
        if (!settled(asked)) return;
        if (!result.ok) { report(result.error); return; }
        mark(targets => requestedTargets(targets, result.value, request));
        if (active) input.current?.focus();
      });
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
// recalled: the draft was taken from the walk through sent messages, which keeps the list shut so the arrows go on through them.
export function useMentions({ projectId, terminalId, draft, input, disabled, recalled, edit, onError, targets, onTargets, holdTargets, reveal }: {
  projectId: string; terminalId: string; draft: string; input: RefObject<HTMLTextAreaElement | null>; disabled: boolean; recalled?: () => boolean;
  edit: (draft: string) => void; onError: (message: string) => void; targets: readonly MentionTarget[]; onTargets: (targets: MentionTarget[]) => void;
  holdTargets: HoldTargets; reveal?: () => void;
}) {
  const [position, setPosition] = useState({ start: 0, end: 0 });
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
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
  const token = disabled || recalled?.() ? null : mentionToken(draft, position.start, position.end);
  const key = token ? JSON.stringify([projectId, token.start, token.end, token.query]) : '';
  const listing = !!key && dismissed !== key;
  const query = token?.query ?? '';
  useEffect(() => { if (dismissed !== key) setDismissed(null); }, [key, dismissed]);
  useEffect(() => { setChosen(null); }, [key, listing]);
  const team = useTeam(listing, projectId, terminalId, reportError), room = team.members.length > 0;
  const searchesFiles = listing && team.known && !room;
  const { files: matches, stale, loading } = useFileSearch(searchesFiles, projectId, query, reportError);
  const prefix = folder?.projectId === projectId && folder.start === token?.start && query.startsWith(folder.prefix) ? folder.prefix.toLowerCase() : '';
  const files = useMemo(() => prefix ? matches.filter(file => file.path.toLowerCase().startsWith(prefix)) : matches, [matches, prefix]);
  const items = useMemo<MentionItem[]>(() => [
    ...(listing ? memberMatches(team.members, query, targets, t) : []).map(match => ({ kind: 'member' as const, ...match })),
    ...files.map(file => ({ kind: 'file' as const, file })),
  ], [listing, team.members, query, targets, files]);
  // The row in hand is kept by what it is, so an answer that comes under it never moves the choice to another row.
  const selection = Math.max(0, items.findIndex(item => itemId(item) === chosen));
  // The list is open with members to pick or files being searched: a team with nobody to match (or still being read) draws nothing, and Enter
  // sends the words as they are.
  const open = listing && (items.length > 0 || searchesFiles);
  const listId = `reading-mentions-${instance}`;
  const optionId = (index: number) => `${listId}-${index}`;
  useEffect(() => { if (open) input.current?.parentElement?.querySelector(`[id="${optionId(selection)}"]`)?.scrollIntoView({ block: 'nearest' }); }, [open, selection, items]);
  // A member, the lead included, leaves the "@…" word out of the words and becomes a mark, however many are marked already. The read of the list it was
  // picked from bears it out: the list may still show the team as last told.
  const complete = (item: MentionItem) => {
    if (!token) return;
    const next = item.kind === 'file' ? insertMention(draft, token, item.file) : withoutMention(draft, token);
    setFolder(item.kind === 'file' && item.file.kind === 'dir' ? { projectId, start: token.start, prefix: item.file.path + '/' } : null);
    if (item.kind === 'member') {
      const box = holdTargets();
      onTargets([...targets, mentionTarget(item)]);
      prove(terminalId, item.member.seat, box, reads.get(terminalId) ?? readMembers(projectId, terminalId), message => reportError.current(message), item.member.copy?.of);
    }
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
    // With no row the owner's words ask for, the list has nothing to move through or pick: the key does what it does without a list.
    if (!items.length || stale) return false;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      setChosen(itemId(items[(selection + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]));
      return true;
    }
    if ((event.key === 'Tab' || event.key === 'Enter') && !event.shiftKey) {
      event.preventDefault(); complete(items[selection]); return true;
    }
    return false;
  };
  // addressed: whether the lead is marked, and the marked roles main's room takes (it refuses the lead's seat); focused: the box took the focus;
  // lastTeam: the members as main told them last, null before any answer; readTeam: the members as they are now, null when they cannot be read (the reason is reported); proving: whether main bears out those of a draft's marks
  // it has not answered for yet, null when there is none.
  const focused = () => { lastIn.set(terminalId, performance.now()); };
  const lastTeam = () => teams.get(terminalId) ?? null;
  const readTeam = async () => {
    if (!roomTalk()?.members) return null;
    const result = await readMembers(projectId, terminalId);
    if (!result.ok) reportError.current(result.error);
    return result.ok ? result.value : null;
  };
  const proving = (draft: string, marks: readonly MentionTarget[]) => {
    const proofs = [...waiting].flatMap(asked => asked.draft === draft && asked.proof && marks.some(({ seat }) => seat === asked.seat) ? [asked.proof] : []);
    return proofs.length ? Promise.all(proofs).then(all => all.every(Boolean)) : null;
  };
  return { open, items, files, loading, searchesFiles, query, selection, listId, optionId, complete, keys, trackCaret, focused, lastTeam, readTeam, proving, addressed: splitTargets(targets) };
}
