// One team memory entry: what it says, who wrote it, how it reached its state, and its evidence in two rows that never
// mix: what the program verified itself, and what the proposer only claimed.
import { CaretDown, CaretRight, CheckCircle, CircleDashed, ClockCounterClockwise, Prohibit, PushPin, Question, SealCheck, Warning } from '@phosphor-icons/react';
import type { KeyboardEvent, ReactNode } from 'react';
import { t } from '../../shared/i18n';
import { modelName } from '../../shared/model-name';
import { relativeTime } from '../../shared/time';
import type { MemoryAnchor, MemoryEntry } from '../../shared/team-memory-types';
import { anchorDetail, anchorRef, anchorWord, eventWord, fieldRows, flagText, invalidReason, kindWord, splitAnchors, stateWords, type FieldRow } from './team-memory';
import type { TeamMemory } from './useTeamMemory';

const STATE_ICONS: Record<string, typeof CircleDashed> = {
  draft: CircleDashed, verified: CheckCircle, locked: PushPin, invalidated: Prohibit, superseded: ClockCounterClockwise,
};
export type SeatName = (seat: string) => string;
// Esc in a form is the form's own: it cancels when that loses nothing and never reaches the dialog, which would close on it.
export const escapeTo = (cancel: (() => void) | false) => (event: KeyboardEvent) => {
  if (event.key !== 'Escape') return;
  event.stopPropagation();
  if (cancel) cancel();
};

// A path in its own block, breakable after each separator.
export function PathList({ paths }: { paths: string[] }) {
  return <ul className="tm-paths">{paths.map((path, at) => <li key={at}><code>
    {path.split(/(?<=[\\/])/).flatMap((part, index) => index ? [<wbr key={index} />, part] : [part])}
  </code></li>)}</ul>;
}

export function Row({ label, children, mark }: { label: ReactNode; children: ReactNode; mark?: string }) {
  return <div className="tm-row" data-row={mark}><dt>{label}</dt><dd>{children}</dd></div>;
}

function FieldValue({ row }: { row: FieldRow }) {
  if (row.shape === 'paths') return <PathList paths={row.values} />;
  if (row.shape === 'list') return <ol className="tm-list">{row.values.map((value, at) => <li key={at}>{value}</li>)}</ol>;
  return row.shape === 'code' ? <code className="tm-code">{row.values[0]}</code> : <p className="tm-text">{row.values[0]}</p>;
}

function ProofRow({ proven, anchors }: { proven: boolean; anchors: MemoryAnchor[] }) {
  const Icon = proven ? SealCheck : Question;
  const label = <><Icon size={14} weight={proven && anchors.length ? 'fill' : 'regular'} aria-hidden="true" />
    <span>{t(proven ? '程序已核实' : '仅为声称')}</span><span className="tm-num" data-count>{anchors.length}</span></>;
  const found = t(proven ? 'Agentrix 自己查到了这些记录。提交和检查是证明；文件和运行只说明出处。' : '写的人这么说，Agentrix 没有查到对应的记录。');
  return <Row label={label} mark={proven ? 'proven' : 'claimed'}>
    <div className={`tm-proof ${proven ? 'is-proven' : 'is-claimed'}`}>
      <p className="tm-hint">{anchors.length ? found : t(proven ? '没有程序核实过的证据。' : '没有只凭声称的证据。')}</p>
      {anchors.length > 0 && <ul className="tm-anchors">{anchors.map((anchor, at) => <li key={at} data-anchor={anchor.type}>
        <span className="tm-anchor-type">{anchorWord(anchor)}</span><code title={anchor.ref}>{anchorRef(anchor)}</code>
        {anchor.detail && <span className="tm-anchor-detail">{anchorDetail(anchor.detail)}</span>}
        {anchor.origin === 'program' && <span className="tm-hint" data-origin>{t('程序补记')}</span>}
      </li>)}</ul>}
    </div>
  </Row>;
}

// The reason and the confirmation of a step that cannot be taken back, in one place.
export function ReasonForm({ memory, label, hint, submitWord, busyWord, returnTo }: {
  memory: TeamMemory; label: string; hint: string; submitWord: string; busyWord: string; returnTo: string;
}) {
  const { form, busy } = memory;
  if (form?.kind !== 'invalidate' && form?.kind !== 'revoke') return null;
  const cancel = () => memory.closeForm(returnTo), field = `tm-reason-${form.id}`;
  return <form className="tm-form" data-form={form.kind} onKeyDown={escapeTo(!busy && cancel)} onSubmit={event => { event.preventDefault(); void memory.submit(); }}>
    <label htmlFor={field}>{label}</label>
    <textarea id={field} rows={2} maxLength={600} autoFocus required value={form.reason} disabled={!!busy} aria-describedby={field + '-hint'}
      onChange={event => memory.setForm({ ...form, reason: event.target.value })} />
    <p id={field + '-hint'} className="tm-hint">{hint}</p>
    <div className="tm-actions">
      <button type="submit" className="seats-btn" data-submit disabled={!form.reason.trim() || !!busy} aria-busy={!!busy}>{busy ? busyWord : submitWord}</button>
      <button type="button" className="seats-btn" data-cancel disabled={!!busy} onClick={cancel}>{t('取消')}</button>
    </div>
  </form>;
}

// Main said this draft replaces an entry the owner locked. That is its own decision, so it is asked by itself.
function ReplaceForm({ memory, returnTo }: { memory: TeamMemory; returnTo: string }) {
  const { form, busy } = memory;
  if (form?.kind !== 'replace') return null;
  const cancel = () => memory.closeForm(returnTo);
  return <div className="tm-form" data-form="replace" role="group" onKeyDown={escapeTo(!busy && cancel)}>
    <div className="seats-banner is-warn"><Warning size={14} aria-hidden="true" />
      <span>{t('这是你钉住的「{title}」（第 {version} 版）的新版本。确认后它替换旧版本并接过钉住，旧版本移到历史。', form.locked)}</span></div>
    <div className="tm-actions">
      <button type="button" className="seats-btn" data-cancel autoFocus disabled={!!busy} onClick={cancel}>{t('取消')}</button>
      <button type="button" className="seats-btn" data-submit disabled={!!busy} aria-busy={!!busy} onClick={() => { void memory.submit(); }}>
        {busy ? t('正在确认…') : t('确认并替换')}</button>
    </div>
  </div>;
}

export function Failure({ memory, target }: { memory: TeamMemory; target: string }) {
  return memory.failure?.target === target
    ? <div className="seats-banner is-bad" role="alert" data-failure><Prohibit size={14} aria-hidden="true" /><span>{memory.failure.message}</span></div> : null;
}

function EntryActions({ entry, memory }: { entry: MemoryEntry; memory: TeamMemory }) {
  const { busy, form } = memory, mine = busy?.target === entry.id ? busy.action : null, at = `[data-entry="${entry.id}"]`;
  if (form?.kind === 'replace' && form.id === entry.id) return <ReplaceForm memory={memory} returnTo={`${at} [data-action="confirm"]`} />;
  if (form?.kind === 'invalidate' && form.id === entry.id) {
    return <ReasonForm memory={memory} label={t('作废原因（必填）')} hint={t('作废后角色不再读到这条，记录留在历史里。这一步不能撤回。')}
      submitWord={t('确认作废')} busyWord={t('正在作废…')} returnTo={`${at} [data-action="invalidate"]`} />;
  }
  const button = (action: string, word: string, busyWord: string, run: () => void) =>
    <button type="button" className="seats-btn" data-action={action} disabled={!!busy} aria-busy={mine === action} onClick={run}>
      {mine === action ? busyWord : word}</button>;
  const invalidate = button('invalidate', t('作废…'), t('正在作废…'), () => memory.openForm({ kind: 'invalidate', id: entry.id, reason: '' }));
  if (entry.state === 'draft') return <div className="tm-actions">{button('confirm', t('确认'), t('正在确认…'), () => { void memory.confirm(entry); })}{invalidate}</div>;
  if (entry.state === 'verified') return <div className="tm-actions">{button('lock', t('钉住'), t('正在钉住…'), () => { void memory.lock(entry); })}{invalidate}</div>;
  if (entry.state !== 'locked') return null;
  return <div className="tm-actions">{button('unlock', t('取消钉住'), t('正在取消钉住…'), () => { void memory.unlock(entry); })}
    <span className="tm-hint">{t('钉住的条目不会被自动替换或丢弃；要作废，先取消钉住。')}</span></div>;
}

function EntryBody({ entry, memory, id }: { entry: MemoryEntry; memory: TeamMemory; id: string }) {
  const { proven, claimed } = splitAnchors(entry.anchors), now = Date.now(), reason = invalidReason(entry);
  return <div id={id} className="tm-card-body">
    <dl className="tm-fields">
      {fieldRows(entry).map(row => <Row key={row.label} label={row.label} mark="field"><FieldValue row={row} /></Row>)}
      {entry.paths?.length > 0 && <Row label={t('适用文件')} mark="paths"><PathList paths={entry.paths} /></Row>}
      <ProofRow proven anchors={proven} />
      <ProofRow proven={false} anchors={claimed} />
      {reason && <Row label={t('作废原因')} mark="reason"><p className="tm-text">{reason}</p></Row>}
      {(entry.events?.length ?? 0) > 0 && <Row label={t('状态记录')} mark="trail"><ol className="tm-trail">{entry.events!.map((event, at) =>
        <li key={at}>{eventWord(event)}<span className="tm-hint">{relativeTime(event.occurred_at, now)}</span></li>)}</ol></Row>}
      <Row label={t('条目编号')} mark="key"><code className="tm-code">{entry.key}</code><span className="tm-hint">{t('第 {version} 版', { version: entry.version })}</span></Row>
    </dl>
    <EntryActions entry={entry} memory={memory} />
  </div>;
}

// byDefault: whether the card starts unfolded. A draft does, since the owner has to read it to decide.
export function MemoryEntryCard({ entry, memory, seatName, byDefault }: { entry: MemoryEntry; memory: TeamMemory; seatName: SeatName; byDefault: boolean }) {
  const open = memory.isOpen(entry.id, byDefault), words = stateWords(entry), { proven, claimed } = splitAnchors(entry.anchors);
  const Icon = STATE_ICONS[entry.state] ?? CircleDashed, body = `tm-entry-${entry.id}`, Caret = open ? CaretDown : CaretRight;
  const seat = entry.author?.seat ? seatName(entry.author.seat) : t(entry.author?.kind === 'orchestrator' ? '总指挥' : '角色');
  const model = entry.author?.model ? modelName(entry.author.model) : t('模型未知');
  return <article className="tm-card" data-entry={entry.id} data-state={entry.state}>
    <div className="tm-card-head">
      <button type="button" className="tm-fold" data-toggle aria-expanded={open} aria-controls={open ? body : undefined} onClick={() => memory.toggle(entry.id, byDefault)}>
        <Caret size={14} aria-hidden="true" /><span className="seats-tag" data-entry-kind={entry.kind}>{kindWord(entry.kind)}</span>
        <span className="tm-title">{entry.title}</span>
      </button>
      <span className="tm-state" data-state-mark><Icon size={16} aria-hidden="true" /><span>{[words.state, words.how].filter(Boolean).join(' · ')}</span></span>
    </div>
    <p className="tm-meta">
      <span data-author>{t('写的人：{seat} · {model}', { seat, model })}</span>
      <span className="tm-count is-proven" data-proven={proven.length}><SealCheck size={14} weight={proven.length ? 'fill' : 'regular'} aria-hidden="true" />
        {t('程序已核实 {count}', { count: proven.length })}</span>
      <span className="tm-count is-claimed" data-claimed={claimed.length}><Question size={14} aria-hidden="true" />{t('仅为声称 {count}', { count: claimed.length })}</span>
      <span>{relativeTime(entry.created_at, Date.now())}</span>
    </p>
    {entry.flags?.map(flag => <div key={flag} className="seats-banner is-warn" data-flag={flag}><Warning size={14} aria-hidden="true" />
      <span>{flagText(flag, entry, seatName)}</span></div>)}
    <Failure memory={memory} target={entry.id} />
    {open && <EntryBody entry={entry} memory={memory} id={body} />}
  </article>;
}
