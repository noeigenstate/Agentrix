// Which parts of a conversation arrived while the owner watched it, and so enter with a short motion (reading-motion.css). Nothing replayed,
// restored, paged in from earlier or loaded with a project enters: while the feed is not live or still restoring, and on its first settled
// commit, everything shown is only learned. After that a new turn or block at the tail, or a new insert, enters once and keeps its kind.
// The owner's own message enters as its bubble is sent (pending:, or a room message sent from this window); the conversation's echo of it
// that replaces the bubble does not enter a second time.
export type EnterKind = 'user' | 'reply' | 'item';
export type ArrivalState = {
  armed: boolean; knownIds: Set<string>; knownInsertKeys: Set<string>; entered: Map<string, EnterKind>; pendingTexts: Map<string, number>;
};
// A turn as the arrival sees it: its id, the ids of its blocks in order (an agent's), and a user turn's words (to match a sent bubble).
export type ArrivalTurn = { id: string; kind: 'user' | 'agent'; text?: string; blocks?: readonly string[] };
export type ArrivalInsert = { key: string; text?: string };
export type ArrivalInput = { live: boolean; restoring: boolean; turns: readonly ArrivalTurn[]; inserts: readonly ArrivalInsert[] };

export const emptyArrival = (): ArrivalState => ({ armed: false, knownIds: new Set(), knownInsertKeys: new Set(), entered: new Map(), pendingTexts: new Map() });

// The owner's bubbles drawn before the conversation holds them: a native message not yet taken, a room message sent from this window.
export const ownInsert = (key: string) => /^(?:pending:|room-sent:|room-[0-9a-f]{8}-)/.test(key);
const normal = (text: string | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
// Inserts share the entered map with turns under their own prefix, so an insert's key never meets an entry's id.
const insertId = (key: string) => `insert:${key}`;

// The motion an insert enters with, if it entered.
export const insertEnter = (state: ArrivalState, key: string) => state.entered.get(insertId(key)) as 'user' | 'reply' | undefined;
// The motion a turn's own block enters with: only a block that came into a turn already shown.
export const itemEnter = (state: ArrivalState, id: string) => state.entered.get(id) === 'item' ? 'item' as const : undefined;
// The motion a turn enters with: the owner's message, or an answer that began after the feed was shown.
export const turnEnter = (state: ArrivalState, id: string) => {
  const kind = state.entered.get(id);
  return kind === 'user' || kind === 'reply' ? kind : undefined;
};

const copy = (state: ArrivalState): ArrivalState => ({ armed: state.armed, knownIds: new Set(state.knownIds), knownInsertKeys: new Set(state.knownInsertKeys),
  entered: new Map(state.entered), pendingTexts: new Map(state.pendingTexts) });
const lastKnown = (ids: readonly string[], known: ReadonlySet<string>) => ids.reduce((found, id, index) => known.has(id) ? index : found, -1);

// Whether a commit shows a turn, block or insert not known before.
const showsNew = (prev: ArrivalState, { turns, inserts }: ArrivalInput) => turns.some(turn => !prev.knownIds.has(turn.id)
  || turn.blocks?.some(id => !prev.knownIds.has(id))) || inserts.some(insert => !prev.knownInsertKeys.has(insert.key));

// Learns what is shown without anything entering (a replay, a restore, the first settled commit).
function baseline(prev: ArrivalState, input: ArrivalInput, armed: boolean): ArrivalState {
  const { turns, inserts } = input;
  if (!showsNew(prev, input) && prev.armed === armed && (armed || !prev.entered.size)) return prev;
  const next = copy(prev);
  for (const turn of turns) {
    if (turn.kind === 'user' && !prev.knownIds.has(turn.id)) echoed(next, turn.text);
    next.knownIds.add(turn.id); turn.blocks?.forEach(id => next.knownIds.add(id));
  }
  // A message sent as the conversation opened stands there already: its bubble is only learned, and its echo must know its words all the same.
  for (const insert of inserts) if (!prev.knownInsertKeys.has(insert.key)) { next.knownInsertKeys.add(insert.key); if (ownInsert(insert.key)) awaitEcho(next, insert.text); }
  next.armed = armed;
  if (!armed) next.entered = new Map();
  return next;
}

// The words of a bubble the owner sees, until the conversation's copy of it comes.
function awaitEcho(next: ArrivalState, text: string | undefined) {
  const words = normal(text);
  if (words) next.pendingTexts.set(words, (next.pendingTexts.get(words) ?? 0) + 1);
}

// A user turn that is the conversation's copy of a bubble that is shown already takes that bubble's words and enters no more.
function echoed(next: ArrivalState, text: string | undefined) {
  const words = normal(text), count = next.pendingTexts.get(words) ?? 0;
  if (!words || !count) return false;
  if (count > 1) next.pendingTexts.set(words, count - 1); else next.pendingTexts.delete(words);
  return true;
}

function learnTurns(prev: ArrivalState, next: ArrivalState, turns: readonly ArrivalTurn[]) {
  // A turn before the last one already shown came from an earlier page: it is learned, never entered.
  const tail = lastKnown(turns.map(turn => turn.id), prev.knownIds);
  turns.forEach((turn, index) => {
    if (!prev.knownIds.has(turn.id)) {
      next.knownIds.add(turn.id); turn.blocks?.forEach(id => next.knownIds.add(id));
      if (index < tail || turn.kind === 'user' && echoed(next, turn.text)) return;
      next.entered.set(turn.id, turn.kind === 'user' ? 'user' : 'reply');
      return;
    }
    const blocks = turn.blocks ?? [], last = lastKnown(blocks, prev.knownIds);
    blocks.forEach((id, order) => {
      if (prev.knownIds.has(id)) return;
      next.knownIds.add(id);
      if (order > last) next.entered.set(id, 'item');
    });
  });
}

function learnInserts(prev: ArrivalState, next: ArrivalState, inserts: readonly ArrivalInsert[]) {
  const fresh = inserts.filter(insert => !prev.knownInsertKeys.has(insert.key));
  // The room's items come to a view after it is shown (they load apart): the first of them that come together are its backlog, not news.
  const backlog = fresh.filter(insert => !ownInsert(insert.key)).length > 1 && ![...prev.knownInsertKeys].some(key => !ownInsert(key));
  for (const insert of fresh) {
    next.knownInsertKeys.add(insert.key);
    if (ownInsert(insert.key)) {
      next.entered.set(insertId(insert.key), 'user');
      awaitEcho(next, insert.text);
    } else if (!backlog) next.entered.set(insertId(insert.key), 'reply');
  }
}

// The state after a commit; the same object when nothing new was shown, so what depends on it keeps its identity.
export function advance(prev: ArrivalState, input: ArrivalInput): ArrivalState {
  const quiet = !input.live || input.restoring;
  if (quiet || !prev.armed) return baseline(prev, input, !quiet);
  if (!showsNew(prev, input)) return prev;
  const next = copy(prev);
  learnTurns(prev, next, input.turns);
  learnInserts(prev, next, input.inserts);
  return next;
}
