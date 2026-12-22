// The panel's state: what main last sent, the one action in flight, the one open form and what the owner unfolded.
// Nothing here guesses a result: after an action the list is read again and shown as main has it, or the failure is shown.
import { useEffect, useRef, useState } from 'react';
import { t } from '../../shared/i18n';
import type { LockedEntry, MemoryEntry, MemoryReceipt, OwnerRule, TeamMemoryApi } from '../../shared/team-memory-types';
import { groupEntries, groupRules, parsePaths, refusalText } from './team-memory';

type Loaded = {
  ready: boolean; loading: boolean; entries: MemoryEntry[]; hasMore: boolean; rules: OwnerRule[];
  // A sentence in place of the lists (an SSH project), or why one of the two reads failed.
  unavailable: string; entriesError: string; rulesError: string;
};
// replace: main answered that confirming this draft replaces an entry the owner locked, and asks for that decision by itself.
export type MemoryForm =
  | { kind: 'invalidate' | 'revoke'; id: string; reason: string }
  | { kind: 'replace'; id: string; locked: LockedEntry }
  | { kind: 'rule'; id: string | null; title: string; body: string; paths: string };
type Action = 'confirm' | 'lock' | 'unlock' | 'invalidate' | 'save-rule' | 'revoke';

const START: Loaded = { ready: false, loading: true, entries: [], hasMore: false, rules: [], unavailable: '', entriesError: '', rulesError: '' };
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
    unavailable: off.length ? refusalText(off[0]) : '', entriesError: failed(entries), rulesError: failed(rules),
  };
}

export function useTeamMemory(projectId: string, shown: boolean) {
  const [data, setData] = useState(START);
  const [busy, setBusy] = useState<{ target: string; action: Action } | null>(null);
  const [failure, setFailure] = useState<{ target: string; message: string } | null>(null);
  const [notice, setNotice] = useState('');
  const [form, setForm] = useState<MemoryForm | null>(null);
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const [kind, setKind] = useState('');
  const root = useRef<HTMLElement>(null), focusNext = useRef(''), alive = useRef(true), reads = useRef(0), readFor = useRef(''), projectRef = useRef(projectId);
  const reload = async () => {
    const mine = ++reads.current;
    readFor.current = projectId;
    setData(previous => ({ ...previous, loading: true }));
    const next = await read(projectId);
    if (alive.current && mine === reads.current) setData({ ...next, ready: true, loading: false });
  };
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // Another project starts from nothing: an open form, a message or an entry of the last one must never act on this one.
  useEffect(() => {
    if (projectRef.current === projectId) return;
    projectRef.current = projectId; focusNext.current = '';
    setData(START); setBusy(null); setFailure(null); setNotice(''); setForm(null); setFolded({}); setKind('');
  }, [projectId]);
  // Read once when the dialog opens, for the tab's count, and again each time the tab is shown: a role may have proposed since.
  useEffect(() => { if (shown || readFor.current !== projectId) void reload(); }, [projectId, shown]);
  // After a card moved or a form closed, focus goes to what stands for it, so the keyboard never falls out of the dialog.
  useEffect(() => {
    if (!focusNext.current) return;
    root.current?.querySelector<HTMLElement>(focusNext.current)?.focus();
    focusNext.current = '';
  });

  const run = async (target: string, action: Action, call: (api: TeamMemoryApi) => Promise<MemoryReceipt>, done: string) => {
    if (busy) return;
    // An answer that comes after the owner went to another project changes nothing there.
    const originProjectId = projectId, current = () => alive.current && projectRef.current === originProjectId;
    setBusy({ target, action }); setFailure(null); setNotice('');
    try {
      const receipt = await call(window.agentrix.teamMemory);
      if (!current()) return;
      if (receipt?.available === false && receipt.locked) return setForm({ kind: 'replace', id: target, locked: receipt.locked });
      if (receipt?.available === false) throw new Error(refusalText(receipt.reason));
      await reload();
      if (!current()) return;
      setForm(null); setNotice(done);
      focusNext.current = '[data-memory-notice]';
    } catch (error) {
      if (current()) setFailure({ target, message: t('没有完成：{message}', { message: messageOf(error) }) });
    } finally {
      if (current()) setBusy(null);
    }
  };
  const submit = () => {
    if (!form) return;
    if (form.kind === 'rule') {
      const input = { ...(form.id && { ruleId: form.id }), title: form.title.trim(), body: form.body.trim(), scopePaths: parsePaths(form.paths) };
      return run(form.id ?? 'new-rule', 'save-rule', api => api.saveRule(projectId, input), form.id ? t('规则已保存为新版本。') : t('规则已保存，对每个角色生效。'));
    }
    const { id } = form;
    if (form.kind === 'replace') return run(id, 'confirm', api => api.confirm(projectId, { entryId: id, replaceLocked: true }), t('已确认并替换，新版本接过了钉住。'));
    const reason = form.reason.trim();
    return form.kind === 'invalidate'
      ? run(id, 'invalidate', api => api.invalidate(projectId, { entryId: id, reason }), t('已作废，这条移到了历史里。'))
      : run(id, 'revoke', api => api.revokeRule(projectId, { ruleId: id, reason }), t('规则已撤销，角色不再读到它。'));
  };
  const entryAction = (action: 'confirm' | 'lock' | 'unlock', done: string) => (entry: MemoryEntry) =>
    run(entry.id, action, api => api[action](projectId, { entryId: entry.id }), done);

  return {
    ...data, groups: groupEntries(data.entries), ruleLines: groupRules(data.rules), busy, failure, notice, form, kind, root,
    reload, setKind, setForm, submit,
    openForm: (next: MemoryForm) => { setFailure(null); setForm(next); },
    // returnTo: the selector of the control that opened the form, which takes the focus back.
    closeForm: (returnTo: string) => { setForm(null); setFailure(null); focusNext.current = returnTo; },
    isOpen: (id: string, byDefault: boolean) => folded[id] ?? byDefault,
    toggle: (id: string, byDefault: boolean) => setFolded(previous => ({ ...previous, [id]: !(previous[id] ?? byDefault) })),
    confirm: entryAction('confirm', t('已确认，这条现在在「已核实」里。')),
    lock: entryAction('lock', t('已钉住，自动流程不会替换或丢弃它。')),
    unlock: entryAction('unlock', t('已取消钉住。')),
  };
}
export type TeamMemory = ReturnType<typeof useTeamMemory>;
