// What the team memory panel shows, worked out from what main sent: the groups and their order, each kind's fields as rows,
// the words for a state and how an entry reached it, where it is proven, and the evidence split into what the program verified and what was only claimed.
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
// Among what the team knows, an entry with a notice comes first, then the locked ones, then by kind. What was dropped or replaced
// comes with the latest change first. The drafts are the lead's to settle: main sends their number alone.
export function groupEntries(entries: MemoryEntry[]) {
  const kindRank = (kind: string) => KINDS.includes(kind) ? KINDS.indexOf(kind) : KINDS.length;
  const rank = (entry: MemoryEntry) => (entry.flags?.length ? 0 : entry.state === 'locked' ? 1 : 2) * (KINDS.length + 1) + kindRank(entry.kind);
  const live = entries.filter(entry => LIVE.has(entry.state)).sort((a, b) => rank(a) - rank(b));
  const since = (entry: MemoryEntry) => arrival(entry)?.occurred_at ?? 0;
  const dropped = entries.filter(entry => !LIVE.has(entry.state)).sort((a, b) => since(b) - since(a));
  return { live, dropped };
}

// Main brings back a dropped entry and one the lead joined to another; one replaced by a newer version of itself stays replaced.
export const comesBack = (entry: MemoryEntry) => entry.state === 'invalidated' || entry.state === 'superseded' && arrival(entry)?.evidence_kind === 'lead_same';

// Every word typed must stand in the entry's title, its fields or its paths. An entry's own text is put together once.
const texts = new WeakMap<MemoryEntry, string>();
const wordsIn = (value: unknown): string[] => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(wordsIn) : [];
function textOf(entry: MemoryEntry) {
  const known = texts.get(entry) ?? wordsIn([entry.title, entry.fields, entry.paths]).join('\n').toLowerCase();
  texts.set(entry, known);
  return known;
}
export function searchEntries(entries: MemoryEntry[], query: string) {
  const wanted = query.toLowerCase().split(/\s+/).filter(Boolean);
  return wanted.length ? entries.filter(entry => wanted.every(word => textOf(entry).includes(word))) : entries;
}

// Where a kept entry is proven, as main found it when it was read: the file and the line it rests on, or no file when the place
// changed or there is none (`none`). Null when main did not say (an older one).
export function placeOf(entry: MemoryEntry & { place?: 'valid' | 'changed' | 'none' }): { file?: string; line?: string; none?: boolean } | null {
  if (!LIVE.has(entry.state) || !entry.place) return null;
  if (entry.place !== 'valid') return { none: entry.place === 'none' };
  const anchor = entry.anchors.filter(item => item.type === 'file' && item.proven && item.detail).pop();
  return anchor ? { file: anchor.ref, line: anchor.detail!.trim() } : null;
}

// How an entry reached a state, by the evidence its event names (team-entries.cjs).
const HOW: Record<string, string> = {
  check_pass: '检查通过', review_pass: '异构审查通过', owner_confirm: '主人确认',
  owner_invalidate: '主人丢弃', reverted: '提交被回滚', owner_replace: '主人确认了新版本', owner_restore: '主人恢复',
  lead_keep: '总指挥整理', lead_drop: '总指挥丢弃',
};
const STATES: Record<string, string> = { verified: '已保留', locked: '已钉住', invalidated: '已丢弃', superseded: '已被新版本取代' };
// An entry the lead found to say the same as another is replaced by that one, not by a newer version of its own.
const stateWord = (state: string, evidence?: string | null) => evidence === 'lead_same' ? t('与另一条重复') : STATES[state] ? t(STATES[state]) : state;
// The event that put an entry where it is. A locked entry says how it became the team's fact, which its own state does not.
function arrival(entry: MemoryEntry) {
  const state = LIVE.has(entry.state) ? 'verified' : entry.state;
  return (entry.events ?? []).filter(event => event.to_state === state && event.from_state !== 'locked').pop();
}
export function stateWords(entry: MemoryEntry) {
  const by = arrival(entry)?.evidence_kind ?? (entry.state === 'locked' ? null : entry.state_evidence);
  return { state: stateWord(entry.state, by), how: by && by !== entry.state && by !== 'lead_same' ? HOW[by] ? t(HOW[by]) : by : '' };
}
// Why the team no longer reads an entry: the reason given with the change, or what the change itself says.
export function droppedReason(entry: MemoryEntry) {
  const event = arrival(entry), by = event?.evidence_kind ?? entry.state_evidence;
  if (event?.note) return event.note;
  if (by === 'lead_same') return t('它和另一条说的是同一件事，团队只读那一条。');
  if (entry.state === 'superseded') return t('已有更新的版本取代它。');
  return t(by === 'reverted' ? '它依据的提交已全部被回滚，Kapelo 自动丢弃了它。' : '没有留下原因。');
}
// One step of an entry's history in words, by the change it made.
export function eventWord(event: { from_state: string | null; to_state: string; evidence_kind: string }) {
  if (event.to_state === 'draft') return t('已提出');
  if (event.to_state === 'verified' && event.from_state === 'locked') return t('已取消钉住');
  const how = HOW[event.evidence_kind] ? t(HOW[event.evidence_kind]) : '';
  if (event.to_state === 'verified' && how) return how;
  return [stateWord(event.to_state, event.evidence_kind), how].filter(Boolean).join(' · ');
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
  if (flag === 'anchor_reverted') return t('它依据的提交已全部被回滚，这条可能不再成立。');
  if (flag !== 'contract_outdated') return t('这条带有提醒（{flag}）。', { flag });
  const seats = [...new Set((entry.outdated_runs ?? []).map(run => run.seat ? seatName(run.seat) : t('角色')))];
  return t('正在运行的 {seats} 手里还是这条约定的旧版本。它们交回时会被退回一次，按现在这版重新核对。',
    { seats: seats.join(currentLanguage() === 'en' ? ', ' : '、') || t('角色') });
}

// Why main did not do what was asked, in words: memory kept elsewhere, or a record that no longer stands as the panel showed it.
const REFUSALS: Record<string, string> = {
  ssh_memory_on_desktop: '团队记忆保存在这台电脑上，远程（SSH）项目暂时还不能使用。',
  entry_not_verified: '只有团队正在用的条目可以钉住。请刷新后再看。',
  entry_not_locked: '这条现在没有钉住。请刷新后再看。',
  entry_locked: '这条已钉住：先取消钉住，才能丢弃。',
  entry_invalidated: '这条已经丢弃了。请刷新后再看。',
  entry_not_invalidated: '这条现在没有被丢弃。请刷新后再看。',
  another_version_live: '团队正在用它的另一个版本：先丢弃那一版，才能恢复这条。',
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
export type Action = 'lock' | 'unlock' | 'invalidate' | 'restore' | 'save-rule' | 'revoke';
const UNDER_WAY: Record<Action, string> = { lock: '正在钉住…', unlock: '正在取消钉住…', invalidate: '正在丢弃…', restore: '正在恢复…', 'save-rule': '正在保存…', revoke: '正在撤销…' };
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
