// The panel's state: what main last sent, the one action in flight, the one open form and what the owner unfolded.
// An action's result shows at once, named as under way and never as done: main's answer makes it done and the lists are read again, or a refusal puts
// back what was there, the form with its words included, and says why.
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { currentLanguage, t } from '../../shared/i18n';
import { keepUnchanged } from '../../shared/keep-unchanged.ts';
import type { LockedEntry, MemoryEntry, MemoryReceipt, OwnerRule, TeamMemoryApi } from '../../shared/team-memory-types';
import { relativeTime } from '../../shared/time';
import { projectGone, onWorkspaceGone } from '../../shared/workspace-gone.ts';
import { groupEntries, groupRules, moveEntry, nextRule, parsePaths, refusalText, type Action, type Change, type RuleLine } from './team-memory';

type Loaded = {
  ready: boolean; loading: boolean; entries: MemoryEntry[]; hasMore: boolean; rules: OwnerRule[];
  // Main's reason to show no lists (an SSH project), said in the interface's language as it is drawn; or why one of the two reads failed.
  unavailable: string; entriesError: string; rulesError: string;
};
// replace: main answered that confirming this draft replaces an entry the owner locked, and asks for that decision by itself.
export type MemoryForm =
  | { kind: 'invalidate' | 'revoke'; id: string; reason: string }
  | { kind: 'replace'; id: string; locked: LockedEntry }
  | { kind: 'rule'; id: string | null; title: string; body: string; paths: string };

// What a form is about, as an action names it.
const formTarget = (form: MemoryForm) => form.id ?? 'new-rule';
// The open form with the words it opened with, and those left for another form with words typed in them: they come back as they are opened again.
type OpenForm = { form: MemoryForm; start: MemoryForm };
type Forms = { open: OpenForm | null; aside: OpenForm[] };
const NO_FORMS: Forms = { open: null, aside: [] };
const typed = ({ form, start }: OpenForm) => JSON.stringify(form) !== JSON.stringify(start);
const openIn = ({ open, aside }: Forms, next: MemoryForm): Forms => {
  const kept = open && typed(open) ? [...aside, open] : aside, same = ({ form }: OpenForm) => form.kind === next.kind && form.id === next.id;
  return { open: kept.find(same) ?? { form: next, start: next }, aside: kept.filter(each => !same(each)) };
};

const START: Loaded = { ready: false, loading: true, entries: [], hasMore: false, rules: [], unavailable: '', entriesError: '', rulesError: '' };
// Each project's lists as last read, shown for that project alone while they are read again.
const last = new Map<string, Loaded>();
// Each project's newest read, whichever panel began it: only that one's answer is kept, and a read overtaken by it answers with it.
const reads = new Map<string, Promise<Loaded>>();
onWorkspaceGone(({ projectIds }) => projectIds.forEach(id => { last.delete(id); reads.delete(id); }));
const startOf = (projectId: string) => ({ ...last.get(projectId) ?? START, loading: true, projectId });
const messageOf = (error: unknown) => error instanceof Error && error.message ? error.message : String(error);

// The two lists are read apart, so one that fails leaves the other readable.
async function read(projectId: string) {
  const [entries, rules] = await Promise.allSettled([
    Promise.resolve().then(() => window.agentrix.teamMemory.entries(projectId)),
    Promise.resolve().then(() => window.agentrix.teamMemory.rules(projectId)),
  ]);
  const off = [entries, rules].flatMap(result => result.status === 'fulfilled' && result.value.available === false ? [result.value.reason] : []);
  const failed = (result: PromiseSettledResult<unknown>) => result.status === 'rejected' ? messageOf(result.reason) : '';
  return {
    entries: entries.status === 'fulfilled' && entries.value.available ? entries.value.entries ?? [] : [],
    hasMore: entries.status === 'fulfilled' && entries.value.available && entries.value.has_more === true,
    rules: rules.status === 'fulfilled' && rules.value.available ? rules.value.rules ?? [] : [],
    unavailable: off.length ? off[0] ?? 'unknown' : '', entriesError: failed(entries), rulesError: failed(rules),
  };
}

function readLists(projectId: string) {
  const reading: Promise<Loaded> = read(projectId).then(lists => {
    // An entry main sent before keeps its object, so its card is not drawn again.
    const { entries = lists.entries, rules = lists.rules } = last.get(projectId) ?? {};
    const next = { ...lists, entries: keepUnchanged(entries, lists.entries), rules: keepUnchanged(rules, lists.rules), ready: true, loading: false }, newest = reads.get(projectId);
    if (newest !== reading) return newest ?? next;
    if (!projectGone(projectId) && !next.entriesError && !next.rulesError) last.set(projectId, next);
    return next;
  });
  reads.set(projectId, reading);
  return reading;
}

// The cards as drawn last. React leaves an element it already has alone, so a card is made anew only when something it shows or acts on changed:
// anything in `scope` for all of them, and for each its own `facts`.
function useCards(scope: readonly unknown[]) {
  const held = useRef({ scope, cards: new Map<string, { facts: readonly unknown[]; card: ReactElement }>() });
  const differ = (now: readonly unknown[], before: readonly unknown[]) => now.length !== before.length || now.some((value, at) => !Object.is(value, before[at]));
  if (differ(scope, held.current.scope)) held.current = { scope, cards: new Map() };
  const { cards } = held.current;
  return (id: string, facts: readonly unknown[], make: () => ReactElement) => {
    const last = cards.get(id);
    if (last && !differ(facts, last.facts)) return last.card;
    const card = make();
    cards.set(id, { facts, card });
    return card;
  };
}
const timeWords = (moments: readonly Parameters<typeof relativeTime>[0][]) => moments.map(at => relativeTime(at, Date.now())).join();

export function useTeamMemory(projectId: string, shown: boolean, seatName: (seat: string) => string) {
  const [held, setHeld] = useState(() => startOf(projectId));
  const [doing, setBusy] = useState<{ target: string; action: Action; change: Change } | null>(null);
  const [failure, setFailure] = useState<{ target: string; message: string } | null>(null);
  const [notice, setNotice] = useState('');
  const [forms, setForms] = useState(NO_FORMS), asked = forms.open?.form ?? null;
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const [kind, setKind] = useState('');
  const root = useRef<HTMLElement>(null), focusNext = useRef(''), alive = useRef(true), acting = useRef<object | null>(null), readFor = useRef(''), projectRef = useRef(projectId);
  // Only this project's own lists and action are ever drawn, also in the render that comes before the effects below.
  const own = held.projectId === projectId, lists = own ? held : startOf(projectId), busy = own ? doing : null;
  const data = busy ? { ...lists, ...busy.change(lists) } : lists, form = busy ? null : asked;
  // Whether the panel is still there, on the project it was on.
  const shows = (id: string) => alive.current && projectRef.current === id;
  const reload = async () => {
    readFor.current = projectId;
    setHeld(previous => previous.projectId === projectId ? { ...previous, loading: true } : startOf(projectId));
    const next = await readLists(projectId);
    if (shows(projectId)) setHeld({ ...next, projectId });
  };
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // Another project starts from its own lists as last read, or from nothing: an open form, a message or an entry of the last one must never act on this one.
  useEffect(() => {
    if (projectRef.current === projectId) return;
    projectRef.current = projectId; focusNext.current = ''; acting.current = null;
    setHeld(startOf(projectId)); setBusy(null); setFailure(null); setNotice(''); setForms(NO_FORMS); setFolded({}); setKind('');
  }, [projectId]);
  // Read once when the dialog opens, for the tab's count, and again each time the tab is shown: a role may have proposed since.
  useEffect(() => { if (shown || readFor.current !== projectId) void reload(); }, [projectId, shown]);
  // After a card moved or a form closed, focus goes to what stands for it, so the keyboard never falls out of the dialog.
  useEffect(() => {
    if (!focusNext.current) return;
    root.current?.querySelector<HTMLElement>(focusNext.current)?.focus();
    focusNext.current = '';
  });

  const run = async (target: string, action: Action, change: Change, call: (api: TeamMemoryApi) => Promise<MemoryReceipt>, done: string) => {
    // Held here and not in the state: a second press in the same frame is drawn from the state before the first.
    if (acting.current) return;
    const act = acting.current = {};
    // An answer that comes after the owner went to another project changes nothing there: it only goes into the lists kept for its own.
    const originProjectId = projectId, current = () => acting.current === act && shows(originProjectId);
    setBusy({ target, action, change }); setFailure(null); setNotice('');
    // The card may leave its group and the form closes: the focus waits where the answer is said.
    focusNext.current = '[data-memory-notice]';
    try {
      const receipt = await call(window.agentrix.teamMemory);
      const known = last.get(originProjectId);
      if (receipt?.available !== false && known) last.set(originProjectId, { ...known, ...change(known) });
      // A read begun before main took the write may not hold it.
      if (!current()) { if (receipt?.available !== false && !projectGone(originProjectId)) void readLists(originProjectId); return; }
      if (receipt?.available === false && receipt.locked) return setForms(forms => openIn(forms, { kind: 'replace', id: target, locked: receipt.locked! }));
      if (receipt?.available === false) throw new Error(refusalText(receipt.reason));
      setHeld(previous => previous.projectId === originProjectId ? { ...previous, ...change(previous) } : previous);
      const others = ({ form }: OpenForm) => formTarget(form) !== target;
      setForms(({ open, aside }) => ({ open: open && others(open) ? open : null, aside: aside.filter(others) })); setNotice(done);
      void reload();
    } catch (error) {
      if (!current()) return;
      setFailure({ target, message: t('没有完成：{message}', { message: messageOf(error) }) });
      // A form that comes back takes the focus itself.
      if (!asked) focusNext.current = `[data-entry="${target}"] [data-action="${action}"]`;
    } finally {
      if (current()) { acting.current = null; setBusy(null); }
    }
  };
  const submit = () => {
    if (!form) return;
    const at = Date.now();
    if (form.kind === 'rule') {
      const id = formTarget(form), words = { title: form.title.trim(), body: form.body.trim(), scopePaths: parsePaths(form.paths) };
      const input = { ...(form.id && { ruleId: form.id }), ...words };
      return run(id, 'save-rule', nextRule(id, words, at), api => api.saveRule(projectId, input), form.id ? t('规则已保存为新版本。') : t('规则已保存，对每个角色生效。'));
    }
    const { id } = form;
    if (form.kind === 'replace') return run(id, 'confirm', lists => moveEntry(id, 'locked', 'owner_replace', at)(moveEntry(form.locked.entry_id, 'superseded', 'superseded', at)(lists)),
      api => api.confirm(projectId, { entryId: id, replaceLocked: true }), t('已确认并替换，新版本接过了钉住。'));
    const reason = form.reason.trim();
    return form.kind === 'invalidate'
      ? run(id, 'invalidate', moveEntry(id, 'invalidated', 'owner_invalidate', at, reason), api => api.invalidate(projectId, { entryId: id, reason }), t('已作废，这条移到了历史里。'))
      : run(id, 'revoke', nextRule(id, { status: 'revoked', reason }, at), api => api.revokeRule(projectId, { ruleId: id, reason }), t('规则已撤销，角色不再读到它。'));
  };
  const card = useCards([projectId, seatName, currentLanguage()]), isOpen = (id: string, byDefault: boolean) => folded[id] ?? byDefault;
  // An action under way locks the buttons of every card that shows some; the form and a failure stand in their own card alone.
  const factsOf = (id: string, buttons: boolean) => [form?.id === id ? form : null, failure?.target === id ? failure : null, buttons || busy?.target === id ? busy : null];
  const entryCard = (entry: MemoryEntry, byDefault: boolean, make: () => ReactElement) => {
    const open = isOpen(entry.id, byDefault), moments = [entry.created_at, ...open ? (entry.events ?? []).map(event => event.occurred_at) : []];
    return card(entry.id, [entry, open, timeWords(moments), ...factsOf(entry.id, open)], make);
  };
  const ruleCard = ({ current, older }: RuleLine, make: () => ReactElement) => card(current.id, [isOpen('rule-history:' + current.key, false),
    timeWords([current, ...older].map(rule => rule.confirmedAt ?? rule.createdAt)), ...factsOf(current.id, true), current, ...older], make);
  const entryAction = (action: 'confirm' | 'lock' | 'unlock', done: string) => (entry: MemoryEntry) =>
    run(entry.id, action, moveEntry(entry.id, action === 'lock' ? 'locked' : 'verified', `owner_${action}`, Date.now()), api => api[action](projectId, { entryId: entry.id }), done);

  return {
    ...data, unavailable: data.unavailable && refusalText(data.unavailable), groups: groupEntries(data.entries), ruleLines: groupRules(data.rules),
    busy, failure, notice, form, kind, root, entryCard, ruleCard,
    // Whether a form holds words that closing the panel would lose; one being sent is main's to answer.
    unsaved: !!form && !!forms.open && typed(forms.open) || forms.aside.length > 0,
    reload, setKind, submit,
    setForm: (form: MemoryForm) => setForms(forms => ({ ...forms, open: { form, start: forms.open?.start ?? form } })),
    openForm: (next: MemoryForm) => { setFailure(null); setForms(forms => openIn(forms, next)); },
    // returnTo: the selector of the control that opened the form, which takes the focus back.
    closeForm: (returnTo: string) => { setForms(forms => ({ ...forms, open: null })); setFailure(null); focusNext.current = returnTo; },
    isOpen,
    toggle: (id: string, byDefault: boolean) => setFolded(previous => ({ ...previous, [id]: !(previous[id] ?? byDefault) })),
    confirm: entryAction('confirm', t('已确认，这条现在在「已核实」里。')),
    lock: entryAction('lock', t('已钉住，自动流程不会替换或丢弃它。')),
    unlock: entryAction('unlock', t('已取消钉住。')),
  };
}
export type TeamMemory = ReturnType<typeof useTeamMemory>;
