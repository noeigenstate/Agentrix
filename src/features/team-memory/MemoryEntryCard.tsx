// One team memory entry: what it says, who wrote it, how it reached its state, where it is proven, and its evidence in two rows that never
// mix: what the program verified itself, and what the proposer only claimed.
import { CaretDown, CaretRight, CheckCircle, CircleDashed, ClockCounterClockwise, MapPin, Prohibit, PushPin, Question, SealCheck, Warning } from '@phosphor-icons/react';
import type { KeyboardEvent, ReactNode } from 'react';
import { t } from '../../shared/i18n';
import { modelName } from '../../shared/model-name';
import { relativeTime } from '../../shared/time';
import type { MemoryAnchor, MemoryEntry } from '../../shared/team-memory-types';
import { anchorDetail, anchorRef, anchorWord, comesBack, droppedReason, eventWord, fieldRows, flagText, kindWord, placeOf, splitAnchors, stateWords, underWay, type FieldRow } from './team-memory';
import type { TeamMemory } from './useTeamMemory';

const STATE_ICONS: Record<string, typeof CircleDashed> = {
  verified: CheckCircle, locked: PushPin, invalidated: Prohibit, superseded: ClockCounterClockwise,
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
  const label = <><Icon size={12} weight={proven && anchors.length ? 'fill' : 'regular'} aria-hidden="true" />
    <span>{t(proven ? '程序已核实' : '仅为声称')}</span><span className="tm-num" data-count>{anchors.length}</span></>;
  const found = t(proven ? 'Kapelo 自己查到了这些记录。提交和检查是证明；文件和运行只说明出处。' : '写的人这么说，Kapelo 没有查到对应的记录。');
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

// The reason and the confirmation of a step, in one place.
export function ReasonForm({ memory, label, hint, submitWord, returnTo }: {
  memory: TeamMemory; label: string; hint: string; submitWord: string; returnTo: string;
}) {
  const { form } = memory;
  if (form?.kind !== 'invalidate' && form?.kind !== 'revoke') return null;
  const cancel = () => memory.closeForm(returnTo), field = `tm-reason-${form.id}`;
  return <form className="tm-form" data-form={form.kind} onKeyDown={escapeTo(cancel)} onSubmit={event => { event.preventDefault(); void memory.submit(); }}>
    <label htmlFor={field}>{label}</label>
    <textarea id={field} rows={2} maxLength={600} autoFocus required value={form.reason} aria-describedby={field + '-hint'}
      onChange={event => memory.setForm({ ...form, reason: event.target.value })} />
    <p id={field + '-hint'} className="tm-hint">{hint}</p>
    <div className="tm-actions">
      <button type="submit" className="seats-btn" data-submit disabled={!form.reason.trim()}>{submitWord}</button>
      <button type="button" className="seats-btn" data-cancel onClick={cancel}>{t('取消')}</button>
    </div>
  </form>;
}

export function Failure({ memory, target }: { memory: TeamMemory; target: string }) {
  return memory.failure?.target === target
    ? <div className="seats-banner is-bad" role="alert" data-failure><Prohibit size={16} aria-hidden="true" /><span>{memory.failure.message}</span></div> : null;
}

function EntryActions({ entry, memory }: { entry: MemoryEntry; memory: TeamMemory }) {
  const { busy, form } = memory, at = `[data-entry="${entry.id}"]`;
  if (form?.kind === 'invalidate' && form.id === entry.id) {
    return <ReasonForm memory={memory} label={t('丢弃原因（必填）')} submitWord={t('确认丢弃')}
      hint={t(memory.canRestore ? '丢弃后成员不再读到这条。它留在「已丢弃」里，随时可以恢复。' : '丢弃后成员不再读到这条，记录留在「已丢弃」里。')} returnTo={`${at} [data-action="invalidate"]`} />;
  }
  const button = (action: string, word: string, run: () => void) =>
    <button type="button" className="seats-btn" data-action={action} disabled={!!busy} onClick={run}>{word}</button>;
  const invalidate = button('invalidate', t('丢弃…'), () => memory.openForm({ kind: 'invalidate', id: entry.id, reason: '' }));
  if (entry.state === 'verified') return <div className="tm-actions">{button('lock', t('钉住'), () => { void memory.lock(entry); })}{invalidate}</div>;
  if (entry.state !== 'locked') return null;
  return <div className="tm-actions">{button('unlock', t('取消钉住'), () => { void memory.unlock(entry); })}
    <span className="tm-hint">{t('钉住的条目不会被自动替换或丢弃；要丢弃，先取消钉住。')}</span></div>;
}

function EntryBody({ entry, memory, id }: { entry: MemoryEntry; memory: TeamMemory; id: string }) {
  const { proven, claimed } = splitAnchors(entry.anchors), now = Date.now();
  return <div id={id} className="tm-card-body">
    <dl className="tm-fields">
      {fieldRows(entry).map(row => <Row key={row.label} label={row.label} mark="field"><FieldValue row={row} /></Row>)}
      {entry.paths?.length > 0 && <Row label={t('适用文件')} mark="paths"><PathList paths={entry.paths} /></Row>}
      <ProofRow proven anchors={proven} />
      <ProofRow proven={false} anchors={claimed} />
      {(entry.events?.length ?? 0) > 0 && <Row label={t('状态记录')} mark="trail"><ol className="tm-trail">{entry.events!.map((event, at) =>
        <li key={at}>{eventWord(event)}<span className="tm-hint">{relativeTime(event.occurred_at, now)}</span></li>)}</ol></Row>}
      <Row label={t('条目编号')} mark="key"><code className="tm-code">{entry.key}</code><span className="tm-hint">{t('第 {version} 版', { version: entry.version })}</span></Row>
    </dl>
    <EntryActions entry={entry} memory={memory} />
  </div>;
}

function Place({ entry }: { entry: MemoryEntry }) {
  const place = placeOf(entry);
  if (!place) return null;
  if (!place.file) return <p className="tm-meta" data-place="check"><span className="tm-count"><Question size={12} aria-hidden="true" />{t(place.none ? '没有出处：成员会先核对再用' : '出处变了：成员会先核对再用')}</span></p>;
  return <p className="tm-meta" data-place="valid"><span className="tm-count"><MapPin size={12} aria-hidden="true" />{t('出处')}</span><code>{place.file}</code><code>{place.line}</code></p>;
}

// byDefault: whether the card starts unfolded, as one with a notice does.
export function MemoryEntryCard({ entry, memory, seatName, byDefault }: { entry: MemoryEntry; memory: TeamMemory; seatName: SeatName; byDefault: boolean }) {
  const open = memory.isOpen(entry.id, byDefault), words = stateWords(entry), { proven, claimed } = splitAnchors(entry.anchors);
  const Icon = STATE_ICONS[entry.state] ?? CircleDashed, body = `tm-entry-${entry.id}`, Caret = open ? CaretDown : CaretRight;
  const seat = entry.author?.seat ? seatName(entry.author.seat) : t(entry.author?.kind === 'orchestrator' ? '总指挥' : '角色');
  // An action's result says that it is still under way until main has answered.
  const how = memory.busy?.target === entry.id ? underWay(memory.busy.action) : words.how;
  const model = entry.author?.model ? modelName(entry.author.model) : t('模型未知'), gone = entry.state === 'invalidated' || entry.state === 'superseded';
  return <article className="tm-card" data-entry={entry.id} data-state={entry.state}>
    <div className="tm-card-head">
      <button type="button" className="tm-fold" data-toggle aria-expanded={open} aria-controls={open ? body : undefined} onClick={() => memory.toggle(entry.id, byDefault)}>
        <Caret size={12} aria-hidden="true" /><span className="seats-tag" data-entry-kind={entry.kind}>{kindWord(entry.kind)}</span>
        <span className="tm-title" id={body + '-title'}>{entry.title}</span>
      </button>
      <span className="tm-state" data-state-mark><Icon size={16} aria-hidden="true" /><span>{[words.state, how].filter(Boolean).join(' · ')}</span></span>
      {comesBack(entry) && memory.canRestore && <button type="button" className="seats-btn" data-action="restore" aria-describedby={body + '-title'}
        disabled={!!memory.busy} onClick={() => { void memory.restore(entry.id); }}>{t('恢复')}</button>}
    </div>
    <p className="tm-meta">
      <span data-author>{t('写的人：{seat} · {model}', { seat, model })}</span>
      <span className="tm-count is-proven" data-proven={proven.length}><SealCheck size={12} weight={proven.length ? 'fill' : 'regular'} aria-hidden="true" />
        {t('程序已核实 {count}', { count: proven.length })}</span>
      <span className="tm-count is-claimed" data-claimed={claimed.length}><Question size={12} aria-hidden="true" />{t('仅为声称 {count}', { count: claimed.length })}</span>
      <span>{relativeTime(entry.created_at, Date.now())}</span>
    </p>
    <Place entry={entry} />
    {gone && <dl className="tm-fields"><Row label={t('为什么不再用')} mark="reason"><p className="tm-text">{droppedReason(entry)}</p></Row></dl>}
    {entry.flags?.map(flag => <div key={flag} className="seats-banner is-warn" data-flag={flag}><Warning size={16} aria-hidden="true" />
      <span>{flagText(flag, entry, seatName)}</span></div>)}
    <Failure memory={memory} target={entry.id} />
    {open && <EntryBody entry={entry} memory={memory} id={body} />}
  </article>;
}
