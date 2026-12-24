import { useContext, type ReactNode } from 'react';
import type { AgentProvider } from '../../shared/agent-events';
import { ClaudeLogo, speakerIconOf } from '../agents/AgentBrandIcon.ts';
import { InsertEnter, InsertLatest } from './insert-enter.ts';

// Main rail nodes belong to user and agent turns. An agent's messages and tools live inside its body.
// Named heads always show their time; child items show it when the minute changes.
// Every step asks for its time each time it is drawn, and wording one is slow: each minute of the day is worded once. The clock read here follows the time zone.
const worded = new Map<string, string>();
export function stepTime(at: number | null | undefined) {
  if (!at) return '';
  const date = new Date(at), key = `${navigator.language} ${date.getHours()}:${date.getMinutes()}`;
  let time = worded.get(key);
  if (time === undefined) worded.set(key, time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }));
  return time;
}

export function TimelineStep({ at, kind, mark, who, detail, status, aside, showTime = true, state, agent, latest: given, look, enter, children }: {
  at: number | null | undefined; kind: 'user' | 'agent'; mark: ReactNode;
  // look: what the step holds, when it is no plain message (a role's report).
  look?: 'report';
  // detail: the speaker's model beside its role, quieter and the first to give way on a narrow card (its full words on hover).
  // status: the latest round's state, in place of the time (it says its own).
  // aside: a control after the time (the round's folded notes).
  who?: string; detail?: string | null; status?: ReactNode; aside?: ReactNode; showTime?: boolean;
  // A node whose steps still run turns; one that failed is marked. agent: whose answer it is, which tints its node.
  state?: 'running' | 'failed' | null; agent?: AgentProvider | null;
  // The newest round's step; earlier rounds' steps speak more quietly. Left out, the insert's around it, and one still at work is always of now.
  latest?: boolean; children: ReactNode;
  // enter: the motion the step arrives with (live-arrival.ts); left out, the insert's around it, if any.
  enter?: 'user' | 'reply';
}) {
  const inserted = useContext(InsertEnter), entering = enter ?? inserted, newest = useContext(InsertLatest), latest = given ?? (newest || state === 'running');
  const time = who || showTime ? stepTime(at) : '';
  const stamp = status ?? (time ? <time dateTime={at ? new Date(at).toISOString() : undefined}>{time}</time> : null);
  return <div className={`reading-step is-${kind}${agent ? ` is-${agent}` : ''}${state ? ` is-${state}` : ''}${latest ? ' is-latest' : ''}${look ? ` is-${look}` : ''}`} data-enter={entering}>
    <span className="reading-node" aria-hidden="true">{mark}</span>
    <div className="reading-step-body">
      {(who || stamp) && <div className="reading-step-head">{who && <b className="reading-step-label">{who}</b>}
        {detail && <span className="reading-step-model" title={detail}>{detail}</span>}{stamp}{aside}</div>}
      {children}
    </div>
  </div>;
}

// enter: the block came into a turn already shown (live-arrival.ts). note: words on the way to an ended round's answer, in sight or folded away (round-notes.ts).
export function AgentTurnItem({ at, kind, showTime, state, enter, note, children }: {
  at: number | null | undefined; kind: 'message' | 'tools'; showTime: boolean;
  state?: 'running' | 'failed' | null; enter?: 'item'; note?: 'shown' | 'folded'; children: ReactNode;
}) {
  const time = showTime ? stepTime(at) : '';
  return <div className={`reading-turn-${kind}${state ? ` is-${state}` : ''}`} data-enter={enter} data-round-note={note} hidden={note === 'folded'}>
    <div className="reading-turn-item-body">
      {kind === 'message' && time && <time dateTime={at ? new Date(at).toISOString() : undefined}>{time}</time>}
      {children}
      {kind === 'tools' && time && <time dateTime={at ? new Date(at).toISOString() : undefined}>{time}</time>}
    </div>
  </div>;
}

// Compatibility for existing conversation imports; the mark is the official Claude vector.
export const ClaudeSpark = ClaudeLogo;

// The speaker's mark on its nodes: the maker of the model that spoke, else the CLI's own.
export function AgentMark({ agent, model }: { agent: AgentProvider; model?: string | null }) {
  const Logo = speakerIconOf(model, agent);
  return <Logo />;
}
