// A role's report in the room, in a light card under the role's name (layout B, soft and layered): its opening (one or two sentences) a size larger and
// semibold with the check counts beside it as light tinted tags (each number before its word: passed green, failed red), the decision it leaves on a
// light row with a tinted label, then its other parts as panels folded under one line each: 完成状态 (each check it ran and what it left unchecked),
// 改动摘要 (what it found or changed) and 详细说明 (the rest of its words). A piece of its words that calls the owner is never folded. The pictures it
// names show as small thumbnails and its pages as one short name each. A panel stays as the owner left it while the window is open (report-open.ts).
// The words are never rewritten: each piece is the role's own Markdown, and only the first paragraph is cut, between two sentences.
import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { CaretDown, CaretRight } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { ownerAskParts } from '../../shared/owner-mention.ts';
import type { HandbackCheck } from '../../shared/room-types';
import { Message } from '../reading/ConversationFeed';
import { FileCards, Markdown, replyFiles } from '../reading/feed-parts';
import type { RunItem } from './room-live';
import { reportOpen, setReportOpen, watchReportOpen } from './report-open';
import { foldReport, reportUnits, type ShownUnit } from './report-units';
import './room-report.css';

type Props = { item: RunItem; name: string; words: string; projectId: string; onError: (message: string) => void };

// The checks a role handed back as tags, each count before its word: the passed ones and, only when there are any, the failed ones. Each tag is an item
// of its own row, so the two counts read apart with no mark between them.
function Checks({ passed, failed }: { passed: number; failed: number }) {
  return <span className="room-checks"><span className="soft-tag room-checks-passed">{t('{passed} 通过', { passed })}</span>
    {failed > 0 && <span className="soft-tag room-checks-failed">{t('{failed} 失败', { failed })}</span>}</span>;
}

// The decision the report leaves to the lead, by main's own fields: its count and the words of the first one, when main recorded them. The label and
// the count of the others hold together, so on a narrow window no piece of the row wraps to a line of its own.
function Decision({ item }: { item: RunItem }) {
  const count = item.handback!.block.needsDecision, text = item.decision?.block.text;
  return <div className="room-report-decide" role="note">
    <span className="room-report-decide-head"><span className="soft-tag room-report-decide-label">{text ? t('待总指挥决定') : t('{count} 件事待总指挥决定', { count })}</span>
      {text && count > 1 && <span className="room-report-decide-more">{t('另有 {count} 件', { count: count - 1 })}</span>}</span>
    {text && <div className="room-report-decide-text"><Markdown text={text} paths="short" /></div>}
  </div>;
}

// One folded part of the report: a line with its name and a quiet count, opening the part under it. Folded, its words stay in the page, hidden.
function Panel({ id, label, meta, children }: { id: string; label: string; meta: string | null; children: ReactNode }) {
  const open = useSyncExternalStore(watchReportOpen, () => reportOpen(id), () => reportOpen(id));
  return <div className={`room-report-panel${open ? ' is-open' : ''}`}>
    <button type="button" className="room-report-panel-head" aria-expanded={open} onClick={() => setReportOpen(id, !open)}>
      {open ? <CaretDown size={13} aria-hidden="true" /> : <CaretRight size={13} aria-hidden="true" />}
      <span className="room-report-panel-label">{label}</span>{meta && <span className="room-report-panel-meta">{meta}</span>}
    </button>
    <div className="room-report-panel-body" hidden={!open}>{children}</div>
  </div>;
}

const CHECK_WORDS: Record<HandbackCheck['status'], string> = { pass: '通过', fail: '失败', skipped: '跳过', error: '出错', running: '进行中' };

// 完成状态: each check the role ran, its result as a tinted tag before its command and its note under it; then what it left unchecked.
function Status({ ran, unverified }: { ran: HandbackCheck[]; unverified: string[] }) {
  return <>
    {ran.map((check, index) => <div key={index} className="room-report-check">
      <span className={`soft-tag room-report-check-tag is-${check.status}`}>{t(CHECK_WORDS[check.status])}</span>
      <div className="room-report-check-text"><code>{check.command}</code>{check.note && <div className="room-report-check-note">{check.note}</div>}</div>
    </div>)}
    {unverified.length > 0 && <div className="room-report-unverified">
      <span className="room-report-subhead">{t('没有验证')}</span>
      {unverified.map((text, index) => <div key={index} className="room-report-unit"><Markdown text={text} paths="short" /></div>)}
    </div>}
  </>;
}

export function RoomReport({ item, name, words, projectId, onError }: Props) {
  const { block: { checks, needsDecision, summary, findings = [], ran = [], unverified = [] }, mentionsOwner } = item.handback!;
  const key = `${projectId}\u0000${item.key}`;
  // A piece that calls the owner, by main's own rule, is never folded away.
  const fold = useMemo(() => foldReport(reportUnits(words), text => mentionsOwner && ownerAskParts(text).some(part => part.token !== null)), [words, mentionsOwner]);
  const named = useMemo(() => replyFiles(summary), [summary]);
  const lead = fold.units[0]?.lead ? fold.units[0] : null, rest = lead ? fold.units.slice(1) : fold.units;
  const unit = (shown: ShownUnit, index: number) => <div key={index} className={`room-report-unit is-${shown.kind}`}>
    <Markdown text={shown.text} ownerAsk={mentionsOwner} paths="short" /></div>;
  const asking = rest.filter(shown => !shown.folded), folded = rest.filter(shown => shown.folded);
  const tally = checks.passed + checks.failed > 0 ? <Checks {...checks} /> : null;
  const top = (heading: ShownUnit | null) => (heading || tally) && <div className="room-report-top">
    {heading && <div className="room-report-lead">{unit(heading, -1)}</div>}{tally}</div>;
  const panels = <>
    {(ran.length > 0 || unverified.length > 0) && <Panel id={`${key}\u0000status`} label={t('完成状态')}
      meta={ran.length ? t('{count} 项检查', { count: ran.length }) : null}><Status ran={ran} unverified={unverified} /></Panel>}
    {findings.length > 0 && <Panel id={`${key}\u0000findings`} label={t('改动摘要')} meta={t('{count} 条', { count: findings.length })}>
      {findings.map((text, index) => <div key={index} className="room-report-unit"><Markdown text={text} paths="short" /></div>)}</Panel>}
    {fold.hidden > 0 && <Panel id={`${key}\u0000words`} label={t('详细说明')} meta={t('{count} 条', { count: fold.hidden })}>
      <div className="room-report-points">{folded.map(unit)}</div></Panel>}
  </>;
  return <div className="room-report">
    {words ? <Message id={`${item.key}:handback`} className="room-report-body" text={words} who={name} onError={onError}>
      {top(lead)}
      {needsDecision > 0 && <Decision item={item} />}
      {asking.length > 0 && <div className="room-report-asks">{asking.map(unit)}</div>}
      {panels}
    </Message> : <>{top(null)}{needsDecision > 0 && <Decision item={item} />}{panels}</>}
    {named.length > 0 && <FileCards projectId={projectId} files={named} renderMarkdown={text => <Markdown text={text} />} onError={onError} quiet compact />}
  </div>;
}
