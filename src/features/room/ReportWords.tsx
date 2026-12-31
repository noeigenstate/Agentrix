// The words of a role's report, laid out as the lead's reply is, in the room (RoomReport.tsx) and in the member window alike: whom it goes to and its
// opening (one short sentence) a size larger, the tags of its checks under it, the decision it leaves, then the rest of its words as one text. With no
// opening the "@" opens the words, or has a line of its own above a decision or where there are none, and the tags stand under all of it, as in a reply.
import { useMemo, type ReactNode } from 'react';
import { CheckTags, Markdown, RoomTo } from '../reading/feed-parts';
import type { PlainNames } from '../reading/member-names.ts';
import { reportParts } from './report-units';
import './room-report.css';

// to: whom it goes to, null where its words call them already; names: the team's, by which the words were read (member-names.ts); onChecks: what a tag
// opens, left out where that is open already; slots: the buttons of the questions still open, in the text's slots (Markdown).
export function ReportWords({ text, to, names, ownerAsk, checks, onChecks, decision, slots }: {
  text: string; to?: string | null; names?: PlainNames; ownerAsk: boolean; checks?: { passed: number; failed: number };
  onChecks?: Parameters<typeof CheckTags>[0]['onOpen']; decision?: ReactNode; slots?: readonly ReactNode[];
}) {
  const { lead, rest } = useMemo(() => reportParts(text), [text]);
  const apart = !!to && !lead && (!!decision || !rest), tags = checks && <CheckTags {...checks} onOpen={onChecks} />;
  const words = (part: string, opens: boolean) => <Markdown text={part} whole={text} ownerAsk={ownerAsk} paths="short" names={names}
    to={opens && to ? to : undefined} slots={slots} />;
  return <>
    {apart && <p className="room-report-to"><RoomTo names={[to]} /></p>}
    {lead && <div className="room-report-lead">{words(lead, true)}</div>}
    {lead && tags}
    {decision}
    {rest && <div className="room-report-points">{words(rest, !lead && !apart)}</div>}
    {!lead && tags}
  </>;
}
