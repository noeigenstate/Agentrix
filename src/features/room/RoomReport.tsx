// A role's report in the room, in a light card under the role's name (layout B, soft and layered): its opening (one or two sentences) a size larger and
// semibold with no counts beside it, the decision it leaves on a light row with a tinted label, then the rest of its words, each piece whole, one under
// another. Nothing is folded, and the checks, findings and unchecked items main recorded beside the words are not drawn: the owner keeps the card to
// its conclusion and data. The pictures it names show as small thumbnails and its pages as one short name each.
// The words are never rewritten: each piece is the role's own Markdown, and only the first paragraph is cut, between two sentences.
import { useMemo } from 'react';
import { t } from '../../shared/i18n';
import { Message } from '../reading/ConversationFeed';
import { FileCards, Markdown, replyFiles } from '../reading/feed-parts';
import type { RunItem } from './room-live';
import { leadReport, reportUnits, type ShownUnit } from './report-units';
import './room-report.css';

type Props = { item: RunItem; name: string; words: string; projectId: string; onError: (message: string) => void };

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
  const { block: { needsDecision, summary }, mentionsOwner } = item.handback!;
  const units = useMemo(() => leadReport(reportUnits(words)), [words]);
  const named = useMemo(() => replyFiles(summary), [summary]);
  const lead = units[0]?.lead ? units[0] : null, rest = lead ? units.slice(1) : units;
  const unit = (shown: ShownUnit, index: number) => <div key={index} className={`room-report-unit is-${shown.kind}`}>
    <Markdown text={shown.text} ownerAsk={mentionsOwner} paths="short" /></div>;
  return <div className="room-report">
    {words ? <Message id={`${item.key}:handback`} className="room-report-body" text={words} who={name} onError={onError}>
      {lead && <div className="room-report-lead">{unit(lead, -1)}</div>}
      {needsDecision > 0 && <Decision item={item} />}
      {rest.length > 0 && <div className="room-report-points">{rest.map(unit)}</div>}
    </Message> : needsDecision > 0 && <Decision item={item} />}
    {named.length > 0 && <FileCards projectId={projectId} files={named} renderMarkdown={text => <Markdown text={text} />} onError={onError} quiet compact />}
  </div>;
}
