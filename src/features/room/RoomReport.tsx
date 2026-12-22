// A role's report in the room, in a light card under the role's name (layout B, soft and layered): its opening (one short sentence) a size larger and
// semibold with no counts beside it, the decision it leaves on a light row with a tinted label, then the rest of its words, each piece whole, one under
// another. Nothing is folded, and the checks, findings and unchecked items main recorded beside the words are not drawn: the owner keeps the card to
// its conclusion and data. A complete 【交付】 block that closes the words is not shown, as in the lead's reply.
// The pictures the whole report names, that block's too, show as small thumbnails and its pages as one short name each.
// The words are never rewritten: each piece is the role's own Markdown, and only the first paragraph is cut, after its opening.
import { useMemo } from 'react';
import { t } from '../../shared/i18n';
import { Message } from '../reading/ConversationFeed';
import { FileCards, Markdown, replyFiles, withoutDelivery } from '../reading/feed-parts';
import type { RunItem } from './room-live';
import { leadReport, reportUnits, type ShownUnit } from './report-units';
import './room-report.css';

type Props = { item: RunItem; name: string; words: string; projectId: string; onError: (message: string) => void };

// The decision the report leaves to the lead, by main's own fields: its count and the words of the first one, when main recorded them. The label and
// the count of the others hold together, so on a narrow window no piece of the row wraps to a line of its own.
function decisionOf(item: RunItem) {
  const count = item.handback!.block.needsDecision, text = item.decision?.block.text;
  return { text, label: text ? t('待总指挥决定') : t('{count} 件事待总指挥决定', { count }), more: text && count > 1 ? t('另有 {count} 件', { count: count - 1 }) : null };
}
function Decision({ item }: { item: RunItem }) {
  const { text, label, more } = decisionOf(item);
  return <div className="room-report-decide" role="note">
    <span className="room-report-decide-head"><span className="soft-tag room-report-decide-label">{label}</span>
      {more && <span className="room-report-decide-more">{more}</span>}</span>
    {text && <div className="room-report-decide-text"><Markdown text={text} paths="short" /></div>}
  </div>;
}

// What 复制 and 引用 take: the report's words, then the decision the card shows among them, under its label.
function copiedWords(words: string, item: RunItem) {
  if (!item.handback!.block.needsDecision) return words;
  const { text, label, more } = decisionOf(item), head = [label, more].filter(Boolean).join(' · ');
  return `${words}\n\n${text ? `${head}${t('：')}\n${text}` : head}`;
}

export function RoomReport({ item, name, words: written, projectId, onError }: Props) {
  const { block: { needsDecision, summary }, mentionsOwner } = item.handback!;
  const words = useMemo(() => withoutDelivery(written), [written]);
  const units = useMemo(() => leadReport(reportUnits(words)), [words]);
  const named = useMemo(() => replyFiles(summary), [summary]);
  const lead = units[0]?.lead ? units[0] : null, rest = lead ? units.slice(1) : units;
  const unit = (shown: ShownUnit, index: number) => <div key={index} className={`room-report-unit is-${shown.kind}`}>
    <Markdown text={shown.text} ownerAsk={mentionsOwner} paths="short" /></div>;
  return <div className="room-report">
    {words ? <Message id={`${item.key}:handback`} className="room-report-body" text={copiedWords(words, item)} who={name} onError={onError}>
      {lead && <div className="room-report-lead">{unit(lead, -1)}</div>}
      {needsDecision > 0 && <Decision item={item} />}
      {rest.length > 0 && <div className="room-report-points">{rest.map(unit)}</div>}
    </Message> : needsDecision > 0 && <Decision item={item} />}
    {named.length > 0 && <FileCards projectId={projectId} files={named} renderMarkdown={text => <Markdown text={text} />} onError={onError} quiet compact />}
  </div>;
}
