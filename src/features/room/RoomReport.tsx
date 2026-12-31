// A role's report in the room, drawn under the role's name as the lead's reply is under its own, with no box: whom it goes to ("@总指挥") and its opening,
// the tags of its checks, the decision and the step to approve it leaves, each as one line in the look of the lead's 需要你决定, then the rest of its words (ReportWords.tsx).
// Nothing is folded, and the commands, findings and unchecked items main recorded beside the words are not drawn: the owner keeps the report to its conclusion
// and data. A complete 【交付】 block that closes the words is not shown, as in the lead's reply.
// The pictures the whole report names, that block's too, show as small thumbnails and its pages as one short name each.
// The words are never rewritten: they are the role's own Markdown, and only the first paragraph is cut, after its opening.
import { useMemo, type MouseEvent, type ReactNode } from 'react';
import { t } from '../../shared/i18n';
import { openStepWord } from '../agents/member-window.ts';
import { Message } from '../reading/ConversationFeed';
import { FileCards, Markdown, MessageOptions, replyFiles, withoutDelivery } from '../reading/feed-parts';
import type { PlainNames } from '../reading/member-names.ts';
import type { RunItem } from './room-live';
import { ReportWords } from './ReportWords';

// to: whom the report goes to, null where its words call them already; names: the team's, by which the words were read (member-names.ts); onOpen: opens the member window on the run.
type Props = { item: RunItem; name: string; words: string; to?: string | null; names?: PlainNames; decider?: string | null; projectId: string; onOpen?: (event: MouseEvent<HTMLElement>) => void;
  onError: (message: string) => void };

export const leavesOpen = ({ handback }: RunItem) => !!handback && (handback.block.needsDecision > 0 || !!handback.block.needsApproval);
// What the report leaves open, by main's own fields: the decisions for the lead, then the steps to approve, each with its count and the words of the first
// one, when main recorded them. The label and the count of the others hold together, so on a narrow window no piece of the row wraps to a line of its own.
// decider: the position a decision is left to, null with one lead.
type Open = { text?: string; label: string; more: string | null };
function openOf(item: RunItem, names?: PlainNames, decider?: string | null): Open[] {
  const { needsDecision, needsApproval = 0, approvalText } = item.handback!.block, read = (said?: string) => said && (names?.(said, false) ?? said);
  const more = (text: string | undefined, count: number) => text && count > 1 ? t('另有 {count} 件', { count: count - 1 }) : null;
  const decision = read(item.decision?.block.text), approval = read(approvalText);
  return [...needsDecision > 0 ? [{ text: decision, label: decisionLabel(needsDecision, !!decision, decider), more: more(decision, needsDecision) }] : [],
    ...needsApproval > 0 ? [{ text: approval, label: openStepWord(t), more: more(approval, needsApproval) }] : []];
}
function decisionLabel(count: number, text: boolean, decider?: string | null) {
  return decider ? text ? t('待{lead}决定', { lead: decider }) : t('{count} 件事待{lead}决定', { count, lead: decider })
    : text ? t('待总指挥决定') : t('{count} 件事待总指挥决定', { count });
}
function OpenLine({ text, label, more, names }: Open & { names?: PlainNames }) {
  return <div className="room-report-decide reading-status is-waiting" role="note">
    <span className="room-report-decide-head"><span className="room-report-decide-label">{label}</span>
      {more && <span className="room-report-decide-more">{more}</span>}</span>
    {text && <div className="room-report-decide-text"><Markdown text={text} paths="short" names={names} cards={false} /></div>}
  </div>;
}

// What 复制 and 引用 take: the report's words, then what it leaves open as the card shows it among them, each under its label.
function copiedWords(words: string, item: RunItem, names?: PlainNames, decider?: string | null) {
  return [words, ...openOf(item, names, decider).map(({ text, label, more }) => {
    const head = [label, more].filter(Boolean).join(' · ');
    return text ? `${head}${t('：')}\n${text}` : head;
  })].join('\n\n');
}

// A report's words as draw lays them out, with the answers of its open questions as buttons where it calls the owner (MessageOptions).
const withOptions = (calls: boolean, { item, ...at }: Pick<Props, 'item' | 'projectId' | 'onError'>, words: string, draw: Parameters<typeof MessageOptions>[0]['children']) =>
  calls ? <MessageOptions {...at} entryId={item.key} text={words}>{draw}</MessageOptions> : draw(words);

// What a role that never handed back said last: its own words, to nobody, with no opening, checks or decision. own: main's record holds them as the
// role's; where it cannot tell (an SSH run, or not read yet) they may be main's own sentence, so nothing calls them the role's.
export function LastWords({ item, name, words, names, own, failed, projectId, onError }: Omit<Props, 'to' | 'onOpen' | 'decider'> & { own: boolean; failed: ReactNode }) {
  const files = useMemo(() => replyFiles(words), [words]), calls = item.handback!.mentionsOwner;
  return <div className="reading-turn"><div className="room-report">
    {failed}
    {own && words && <p className="room-last-label">{t('最后说的话')}</p>}
    {words && <Message id={`${item.key}:handback`} className="room-report-body room-last-words" text={words} who={name} onError={onError}>
      {withOptions(calls, { item, projectId, onError }, words, (text, slots) => <Markdown text={text} ownerAsk={calls} paths="short" names={names} slots={slots} />)}</Message>}
    {files.length > 0 && <FileCards projectId={projectId} files={files} renderMarkdown={text => <Markdown text={text} />} onError={onError} quiet compact />}
  </div></div>;
}

export function RoomReport({ item, name, words: written, to, names, decider, projectId, onOpen, onError, failed }: Props & { failed?: ReactNode }) {
  const { block: { summary, checks }, mentionsOwner } = item.handback!;
  const words = useMemo(() => withoutDelivery(written), [written]), named = useMemo(() => replyFiles(summary), [summary]);
  const report = withOptions(mentionsOwner, { item, projectId, onError }, words, (text, slots) => <ReportWords text={text} slots={slots} to={to} names={names} ownerAsk={mentionsOwner} checks={checks} onChecks={onOpen}
    decision={leavesOpen(item) && openOf(item, names, decider).map(open => <OpenLine key={open.label} {...open} names={names} />)} />);
  return <div className="reading-turn"><div className="room-report">
    {failed}
    {words ? <Message id={`${item.key}:handback`} className="room-report-body" text={copiedWords(words, item, names, decider)} who={name} onError={onError}>{report}</Message> : report}
    {named.length > 0 && <FileCards projectId={projectId} files={named} renderMarkdown={text => <Markdown text={text} />} onError={onError} quiet compact />}
  </div></div>;
}
