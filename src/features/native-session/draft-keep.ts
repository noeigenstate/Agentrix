// The copy of a terminal's drafts that outlives the page (a reload, also the one after a crashed page), in the window's sessionStorage. draft-handoff.ts makes
// it and reads it; here it is only written, shortly after typing pauses or every 2 seconds while it goes on, and at once for anything else, never at a key. The
// words and each picture have an entry of their own, so a pause in typing writes no picture again, and LIST names them all by terminal, with each picture's
// length: what belongs to a terminal is found without its card. Whatever the storage refuses is left out: a picture then counts as missing.
// The words and quote of the box and of the refused messages alone go to main with it, for a start of the app: that has no sessionStorage of before, and
// localStorage is on disk only later.
import { wordsOn } from '../../shared/room-types.ts';
import type { ReturnedDraft, TypedDraft } from '../../shared/types';
import type { MessageQuote } from '../reading/feed-parts';
import type { NativeBridge } from './native-bridge.ts';

const LIST = 'agentrix:drafts', WORDS = 'agentrix:drafts:', PICTURE = 'agentrix:draft-picture:';
const PAUSE = 400, MOST_PAUSES = 5;
// The characters the pictures of all terminals take at most: four of the largest a box takes, and well within what Electron lets a page store, so they never
// push out words.
const PICTURE_ROOM = 32_000_000;

type Listed = Record<string, Record<string, number>>;
type Pictured = { images: string[]; missing?: number };
type Kept = { id: string; text: string; quote: MessageQuote | null; images: string[]; targets: readonly { lead?: true }[]; missing?: number; nobody?: true;
  from?: { send: number; ways: readonly string[] }; why?: Readonly<Record<string, string>> };
type Copy = { box: Kept; unsent: readonly Kept[]; sends: readonly { roomId: string }[]; revision: number };
type Read = (terminalId: string) => Copy;
// The entry of each picture of a terminal's drafts, by the picture; one with no room has a name here and none in LIST.
const pictures = new Map<string, Map<string, string>>();
const waiting = new Map<string, { read: Read; more: boolean; pauses: number; timer: ReturnType<typeof setTimeout> }>();

// None where the page has no storage, or may not use it.
function store(): Storage | null { try { return window.sessionStorage ?? null; } catch { return null; } }
function put(storage: Storage, key: string, value: string) { try { storage.setItem(key, value); return true; } catch { return false; } }
const isPictured = (value: unknown): value is Pictured => Array.isArray((value as Pictured | null)?.images);
const listed = (storage: Storage): Listed => JSON.parse(storage.getItem(LIST) ?? '{}');
function list(storage: Storage, all: Listed) {
  const now = JSON.stringify(all);
  return now === storage.getItem(LIST) || put(storage, LIST, now);
}
const roomLeft = (all: Listed) => PICTURE_ROOM - Object.values(all).flatMap(Object.values<number>).reduce((sum, length) => sum + length, 0);

// The words and quote of the box and of the refused messages, for a start of the app: main has them (electron/app/typed-drafts.cjs).
const TYPED_ROOM = 100_000, MOST_RETURNED = 10;
// The reasons a refused message is kept with, by who refused it ('': the lead). None unless everybody it stands for refused it outright: only main's word, gone by
// the next start, tells whether the others have it. A "!" line may have run before its call failed, so it is not kept. What the room recorded for its members is offered there again, so it is kept for the lead alone.
function refusals(terminalId: string, { text, from, why = {}, targets }: Kept, sends: Copy['sends']) {
  const refused = Object.entries(why);
  if (text.startsWith('!') || !refused.length || refused.length < (from?.ways.length ?? (targets.length || 1))) return null;
  const left = from && wordsOn(terminalId, sends[from.send].roomId) ? refused.filter(([way]) => !way) : refused;
  return left.length ? Object.fromEntries(left) : null;
}
function wordsIn(terminalId: string, draft: Kept, sends: Copy['sends']) {
  const { text, quote, images, targets, from, why, nobody } = draft, back = from || why ? refusals(terminalId, draft, sends) : undefined;
  const length = text.length + (quote ? quote.who.length + quote.excerpt.length : 0), missing = images.length + (draft.missing ?? 0);
  if (back === null || !length || length > TYPED_ROOM) return null;
  const others = back ? Object.keys(back).some(way => way) : nobody || targets.some(({ lead }) => !lead);
  return { text, quote, ...(missing && { missing }), ...(others && { nobody: true as const }), ...(back && { why: back }) };
}
function typedIn(terminalId: string, { box, unsent, sends, revision }: Copy): TypedDraft | null {
  const typed = wordsIn(terminalId, box, sends);
  const returned = unsent.flatMap((draft): ReturnedDraft[] => { const words = draft.why && wordsIn(terminalId, draft, sends); return words ? [{ id: draft.id, ...words }] : []; }).slice(-MOST_RETURNED);
  return typed || returned.length ? { ...(typed ?? { text: '', quote: null }), revision, ...(returned.length && { returned }) } : null;
}
let main: Pick<NativeBridge, 'keepTyped'> | null = null;
export const keepWith = (bridge: NonNullable<typeof main>) => { main = bridge; };
const keepTyped = (terminalId: string, typed: TypedDraft | null) => main?.keepTyped?.(terminalId, typed);

function write(terminalId: string, read: Read) {
  const storage = store(), copy = read(terminalId);
  keepTyped(terminalId, typedIn(terminalId, copy));
  if (!storage) return;
  const all = listed(storage), mine = all[terminalId] ??= {}, had = pictures.get(terminalId), now = new Map<string, string>();
  const refOf = (picture: string) => {
    const ref = now.get(picture) ?? had?.get(picture) ?? PICTURE + crypto.randomUUID();
    now.set(picture, ref);
    return ref;
  };
  const words = JSON.stringify(copy, (_key, value) => isPictured(value) ? { ...value, images: value.images.map(refOf) } : value);
  for (const [picture, ref] of had ?? []) if (!now.has(picture)) { storage.removeItem(ref); delete mine[ref]; }
  // An older copy would bring back what was sent or discarded since, so none is better.
  if (!list(storage, all) || !put(storage, WORDS + terminalId, words)) { dropPage(terminalId); return; }
  pictures.set(terminalId, now);
  for (const [picture, ref] of now) {
    if (ref in mine || picture.length > roomLeft(all)) continue;
    mine[ref] = picture.length;
    if (!list(storage, all) || !put(storage, ref, picture)) { delete mine[ref]; list(storage, all); }
  }
}

function stopWaiting(terminalId: string) { clearTimeout(waiting.get(terminalId)?.timer); waiting.delete(terminalId); }
function paused(terminalId: string) {
  const wait = waiting.get(terminalId);
  if (!wait) return;
  if (wait.more && ++wait.pauses < MOST_PAUSES) { wait.more = false; wait.timer = setTimeout(paused, PAUSE, terminalId); return; }
  waiting.delete(terminalId); write(terminalId, wait.read);
}
const flush = () => { for (const [terminalId, { read }] of [...waiting]) { stopWaiting(terminalId); write(terminalId, read); } };

// typing: only the words of the box changed. A key while a write already waits just notes that there was one.
export function keepCopy(terminalId: string, read: Read, typing: boolean) {
  const wait = waiting.get(terminalId);
  if (typing && wait) { wait.more = true; return; }
  if (!store() && !main?.keepTyped) return;
  if (!typing) { stopWaiting(terminalId); write(terminalId, read); return; }
  window.addEventListener?.('pagehide', flush);
  waiting.set(terminalId, { read, more: false, pauses: 0, timer: setTimeout(paused, PAUSE, terminalId) });
}

export function dropCopy(terminalId: string) {
  stopWaiting(terminalId);
  keepTyped(terminalId, null);
  dropPage(terminalId);
}
function dropPage(terminalId: string) {
  pictures.delete(terminalId);
  const storage = store();
  if (!storage) return;
  const { [terminalId]: mine, ...others } = listed(storage);
  if (!mine) return;
  for (const key of [WORDS + terminalId, ...Object.keys(mine)]) storage.removeItem(key);
  if (Object.keys(others).length) list(storage, others); else storage.removeItem(LIST);
}
// Only the copies of these terminals stay.
export function dropOthers(terminalIds: ReadonlySet<string>) {
  const storage = store();
  if (storage) for (const id of Object.keys(listed(storage))) if (!terminalIds.has(id)) dropCopy(id);
}

// The copy the page before left, each of its drafts with the pictures that are there and the number of those that are not.
export function readCopy<T>(terminalId: string): T | null {
  const storage = store(), words = storage?.getItem(WORDS + terminalId), found = new Map<string, string>();
  if (!storage || !words) return null;
  const copy = JSON.parse(words, (_key, value) => {
    if (!isPictured(value)) return value;
    const images = value.images.flatMap(ref => {
      const picture = storage.getItem(ref);
      if (picture !== null) found.set(picture, ref);
      return picture ?? [];
    });
    const missing = (value.missing ?? 0) + value.images.length - images.length;
    return { ...value, images, ...(missing && { missing }) };
  }) as T;
  pictures.set(terminalId, found);
  return copy;
}
