// What the team memory panel shows, worked out from what main sent: the groups and their order, each kind's fields as rows,
// the words for a state and how an entry reached it, and the evidence split into what the program verified and what was only claimed.
import { currentLanguage, t } from '../../shared/i18n';
import type { MemoryAnchor, MemoryEntry, MemoryFields, MemoryState, OwnerRule } from '../../shared/team-memory-types';

// The order a team reads its memory in (team-projection.cjs): what binds the code first, what was learned after.
export const KINDS = ['contract', 'constraint', 'decision', 'pitfall', 'dead_end'];
const KIND_WORDS: Record<string, string> = { contract: '接口约定', constraint: '约束', decision: '决定', pitfall: '踩过的坑', dead_end: '走不通的路' };
export const kindWord = (kind: string) => KIND_WORDS[kind] ? t(KIND_WORDS[kind]) : kind;

export type FieldRow = { label: string; shape: 'text' | 'list' | 'paths' | 'code'; values: string[] };
const row = (shape: FieldRow['shape']) => (label: string, values: (string | undefined)[] = []): FieldRow[] => {
  const kept = values.filter((value): value is string => typeof value === 'string' && value !== '');
  return kept.length ? [{ label: t(label), shape, values: kept }] : [];
};
const text = row('text'), list = row('list'), paths = row('paths'), code = row('code');
const FIELD_ROWS: Record<string, (fields: MemoryFields) => FieldRow[]> = {
  decision: fields => [...text('决定', [fields.statement]), ...text('理由', [fields.reason]),
    ...list('没选的方案', fields.alternatives?.map(item => t('{option}：没选，因为{reason}', { option: item.option, reason: item.rejected_because })))],
  contract: fields => [...text('约定对象', [fields.subject]), ...list('条款', fields.terms),
    ...paths('提供方', fields.provider_paths), ...paths('使用方', fields.consumer_paths)],
  constraint: fields => [...text('规则', [fields.rule]), ...code('检查命令', [fields.check?.command])],
  pitfall: fields => [...text('现象', [fields.symptom]), ...text('原因', [fields.cause]), ...text('怎么避开', [fields.avoid])],
  dead_end: fields => [...text('试过什么', [fields.tried]), ...text('为什么不行', [fields.failed_because]), ...text('所以', [fields.constraint])],
};
// A kind this version does not know still reads as labelled rows, never as one JSON blob.
const plainRows = (fields: Record<string, unknown>): FieldRow[] => Object.entries(fields)
  .map(([label, value]) => ({ label, shape: 'text' as const, values: [typeof value === 'string' ? value : JSON.stringify(value)] }));
export const fieldRows = (entry: MemoryEntry) => (FIELD_ROWS[entry.kind] ?? plainRows)(entry.fields ?? {});

const LIVE = new Set(['verified', 'locked']);
const taskId = (entry: MemoryEntry) => entry.task_id ?? (typeof entry.task === 'string' ? entry.task : entry.task?.id) ?? null;
const taskTitle = (entry: MemoryEntry) => typeof entry.task === 'object' && entry.task?.title || null;
export type TaskDrafts = { task: string | null; title: string | null; entries: MemoryEntry[] };

// Drafts wait for the owner, by task: the ones of no task first, since only the owner can confirm those. Among what the team
// follows, an entry to review again comes first, then the locked ones, then by kind; history is everything else.
export function groupEntries(entries: MemoryEntry[]) {
  const tasks = new Map<string | null, TaskDrafts>();
  for (const entry of entries.filter(item => item.state === 'draft')) {
    const task = taskId(entry), group = tasks.get(task) ?? { task, title: null, entries: [] };
    tasks.set(task, { ...group, title: group.title ?? taskTitle(entry), entries: [...group.entries, entry] });
  }
  const waiting = [...tasks.values()].sort((a, b) => Number(a.task !== null) - Number(b.task !== null));
  const kindRank = (kind: string) => KINDS.includes(kind) ? KINDS.indexOf(kind) : KINDS.length;
  const rank = (entry: MemoryEntry) => (entry.flags?.length ? 0 : entry.state === 'locked' ? 1 : 2) * (KINDS.length + 1) + kindRank(entry.kind);
  const live = entries.filter(entry => LIVE.has(entry.state)).sort((a, b) => rank(a) - rank(b));
  const history = entries.filter(entry => entry.state !== 'draft' && !LIVE.has(entry.state));
  return { waiting, drafts: entries.length - live.length - history.length, live, history };
}

// How an entry reached a state, by the evidence its event names (team-entries.cjs).
const HOW: Record<string, string> = {
  check_pass: '检查通过', review_pass: '异构审查通过', owner_confirm: '主人确认',
  owner_invalidate: '主人作废', reverted: '提交被回滚', owner_replace: '主人确认了新版本',
};
const STATES: Record<string, string> = { draft: '待核实', verified: '已核实', locked: '已钉住', invalidated: '已作废', superseded: '已被新版本取代' };
// The event that put an entry where it is. A locked entry says how it became the team's fact, which its own state does not.
function arrival(entry: MemoryEntry) {
  const state = LIVE.has(entry.state) ? 'verified' : entry.state;
  return (entry.events ?? []).filter(event => event.to_state === state && event.from_state !== 'locked').pop();
}
export function stateWords(entry: MemoryEntry) {
  const by = entry.state === 'draft' ? null : arrival(entry)?.evidence_kind ?? (entry.state === 'locked' ? null : entry.state_evidence);
  return { state: STATES[entry.state] ? t(STATES[entry.state]) : entry.state, how: by && by !== entry.state ? HOW[by] ? t(HOW[by]) : by : '' };
}
// Why an invalidated entry was invalidated: the owner's reason, or the revert the program acted on.
export function invalidReason(entry: MemoryEntry) {
  const event = entry.state === 'invalidated' ? arrival(entry) : undefined;
  return event?.note || (event?.evidence_kind === 'reverted' ? t('它依据的提交已全部被回滚，Agentrix 自动作废了它。') : '');
}
// One step of an entry's history in words, by the change it made.
export function eventWord(event: { from_state: string | null; to_state: string; evidence_kind: string }) {
  if (event.to_state === 'draft') return t('已提出');
  if (event.to_state === 'verified' && event.from_state === 'locked') return t('已取消钉住');
  const how = HOW[event.evidence_kind] ? t(HOW[event.evidence_kind]) : '';
  if (event.to_state === 'verified' && how) return how;
  return [STATES[event.to_state] ? t(STATES[event.to_state]) : event.to_state, how].filter(Boolean).join(' · ');
}

const ANCHOR_WORDS: Record<string, string> = { commit: 'Git 提交', check: '检查', file: '文件', run: '运行' };
export const anchorWord = (anchor: MemoryAnchor) => ANCHOR_WORDS[anchor.type] ? t(ANCHOR_WORDS[anchor.type]) : anchor.type;
// The details the program writes itself (team-evidence.cjs) are said in the owner's language; an author's own words stay as written.
const OBSERVED: Record<string, string> = { pass: '程序看到通过：{command}', fail: '程序看到失败：{command}', error: '程序看到出错：{command}' };
export function anchorDetail(detail: string) {
  if (detail === 'recorded for the task') return t('任务记录的提交');
  const [, status, command] = /^observed (pass|fail|error): ([\s\S]*)$/.exec(detail) ?? [];
  return status ? t(OBSERVED[status], { command }) : detail;
}
export const anchorRef = (anchor: MemoryAnchor) => anchor.type === 'commit' ? anchor.ref.slice(0, 10) : anchor.ref;
export const splitAnchors = (anchors: MemoryAnchor[] = []) => ({
  proven: anchors.filter(anchor => anchor.proven === true), claimed: anchors.filter(anchor => anchor.proven !== true),
});

// What a flag on a live entry means for the owner. seatName: the dialog's name for a seat.
export function flagText(flag: string, entry: MemoryEntry, seatName: (seat: string) => string) {
  if (flag === 'anchor_reverted') return t('它依据的提交已全部被回滚，这条可能不再成立。请复核：保留它，或作废它（钉住的要先取消钉住）。');
  if (flag !== 'contract_outdated') return t('需要你复核（{flag}）。', { flag });
  const seats = [...new Set((entry.outdated_runs ?? []).map(run => run.seat ? seatName(run.seat) : t('角色')))];
  return t('正在运行的 {seats} 手里还是这条约定的旧版本。它们交回时会被退回一次，按现在这版重新核对。',
    { seats: seats.join(currentLanguage() === 'en' ? ', ' : '、') || t('角色') });
}

// Why main did not do what was asked, in words: memory kept elsewhere, or a record that no longer stands as the panel showed it.
const REFUSALS: Record<string, string> = {
  ssh_memory_on_desktop: '团队记忆保存在这台电脑上，远程（SSH）项目暂时还不能使用。',
  entry_not_verified: '只有已核实的条目可以钉住。请刷新后再看。',
  entry_not_locked: '这条现在没有钉住。请刷新后再看。',
  entry_locked: '这条已钉住：先取消钉住，才能作废。',
  entry_invalidated: '这条已经作废了。请刷新后再看。',
  stale_rule: '这条规则已经有更新的版本。请刷新后在最新版本上修改。',
  unknown_record: '找不到这条记录。请刷新后再看。',
};
export const refusalText = (reason = 'unknown') => REFUSALS[reason] ? t(REFUSALS[reason]) : t('团队记忆现在不可用（{reason}）。请稍后重试。', { reason });
// What main accepts for a rule's paths (ipc.cjs `rule-save`): at most 20, each at most 200 characters.
export const pathsFit = (paths: string[]) => paths.length <= 20 && paths.every(path => path.length <= 200);

export type RuleLine = { current: OwnerRule; older: OwnerRule[] };
// One line per rule key, its newest version standing for it. A rule in force or proposed is listed; a revoked one is history.
export function groupRules(rules: OwnerRule[]) {
  const keys = new Map<string, OwnerRule[]>();
  for (const rule of rules) keys.set(rule.key, [...keys.get(rule.key) ?? [], rule]);
  const lines = [...keys.values()].map(versions => {
    const [current, ...older] = [...versions].sort((a, b) => b.version - a.version);
    return { current, older };
  });
  const listed = (line: RuleLine) => line.current.status === 'active' || line.current.status === 'proposed';
  return { live: lines.filter(listed), ended: lines.filter(line => !listed(line)) };
}
// What an action under way is called, on the card that already shows its result.
export type Action = 'confirm' | 'lock' | 'unlock' | 'invalidate' | 'save-rule' | 'revoke';
const UNDER_WAY: Record<Action, string> = { confirm: '正在确认…', lock: '正在钉住…', unlock: '正在取消钉住…', invalidate: '正在作废…', 'save-rule': '正在保存…', revoke: '正在撤销…' };
export const underWay = (action: Action) => t(UNDER_WAY[action]);

// The lists as they read once main has done what the owner asked. A rule's next version keeps the id it is asked for by, until main's own comes.
export type Lists = { entries: MemoryEntry[]; rules: OwnerRule[] };
export type Change = (lists: Lists) => Lists;
export const moveEntry = (id: string, to: MemoryState, evidence: string, at: number, note?: string): Change => ({ entries, rules }) => ({ rules, entries: entries.map(entry =>
  entry.id !== id || entry.state === to ? entry : { ...entry, state: to, state_evidence: evidence, events: [...entry.events ?? [],
    { from_state: entry.state, to_state: to, actor_kind: 'owner', evidence_kind: evidence, occurred_at: at, note }] }) });
export const nextRule = (id: string, patch: Partial<OwnerRule>, at: number): Change => ({ entries, rules }) => {
  const base = rules.find(rule => rule.id === id), next = { scopePaths: [], title: '', body: '', ...base, status: 'active' as const, ...patch, id, key: base?.key ?? id,
    version: (base?.version ?? 0) + 1, createdAt: at, confirmedAt: at };
  return { entries, rules: [next, ...rules.map(rule => rule === base ? { ...rule, id: id + ':before', status: 'superseded' as const } : rule)] };
};

const RULE_STATES: Record<string, string> = { proposed: '提议中，尚未生效', active: '生效中', superseded: '已被新版本取代', revoked: '已撤销' };
export const ruleState = (rule: OwnerRule) => RULE_STATES[rule.status] ? t(RULE_STATES[rule.status]) : rule.status;
// The paths a rule applies to, one per line as the owner typed them.
export const parsePaths = (value: string) => value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
