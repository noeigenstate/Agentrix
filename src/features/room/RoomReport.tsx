// A role's report in the room, in a light card under the role's name (layout B, soft and layered): its opening sentence a size larger and semibold with
// the check counts beside it as light tinted tags (each number before its word: passed green, failed red), the decision it leaves on a light row with a
// tinted label, then its points one under another with no bullets and no indents, the pictures it names as small thumbnails and its pages as one short
// name each. A long report shows its opening and first points; the rest opens with "展开全文 · 还有 N 条" and closes again, and stays as the owner left
// it while the window is open (report-open.ts). The words are never rewritten or cut: each piece is the role's own Markdown.
import { useMemo, useSyncExternalStore } from 'react';
import { CaretDown, CaretUp } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { ownerAskParts } from '../../shared/owner-mention.ts';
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

export function RoomReport({ item, name, words, projectId, onError }: Props) {
  const { block: { checks, needsDecision, summary }, mentionsOwner } = item.handback!, key = `${projectId}\u0000${item.key}`;
  const open = useSyncExternalStore(watchReportOpen, () => reportOpen(key), () => reportOpen(key));
  // A piece that calls the owner, by main's own rule, is never folded away.
  const fold = useMemo(() => foldReport(reportUnits(words), text => mentionsOwner && ownerAskParts(text).some(part => part.token !== null)), [words, mentionsOwner]);
  const named = useMemo(() => replyFiles(summary), [summary]);
  const lead = fold.units[0]?.lead ? fold.units[0] : null, rest = lead ? fold.units.slice(1) : fold.units;
  const unit = (shown: ShownUnit, index: number) => <div key={index} className={`room-report-unit is-${shown.kind}`}
    hidden={shown.folded && !open}><Markdown text={shown.text} ownerAsk={mentionsOwner} paths="short" /></div>;
  const tally = checks.passed + checks.failed > 0 ? <Checks {...checks} /> : null;
  const top = (heading: ShownUnit | null) => (heading || tally) && <div className="room-report-top">
    {heading && <div className="room-report-lead">{unit(heading, -1)}</div>}{tally}</div>;
  return <div className="room-report">
    {words ? <Message id={`${item.key}:handback`} className="room-report-body" text={words} who={name} onError={onError}>
      {top(lead)}
      {needsDecision > 0 && <Decision item={item} />}
      {rest.length > 0 && <div className="room-report-points">{rest.map(unit)}</div>}
    </Message> : <>{top(null)}{needsDecision > 0 && <Decision item={item} />}</>}
    {fold.hidden > 0 && <button type="button" className="room-report-more" aria-expanded={open} onClick={() => setReportOpen(key, !open)}>
      {open ? t('收起') : t('展开全文 · 还有 {count} 条', { count: fold.hidden })}
      {open ? <CaretUp size={14} aria-hidden="true" /> : <CaretDown size={14} aria-hidden="true" />}</button>}
    {named.length > 0 && <FileCards projectId={projectId} files={named} renderMarkdown={text => <Markdown text={text} />} onError={onError} quiet compact />}
  </div>;
}
