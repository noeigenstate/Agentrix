// The copy of a terminal's drafts that outlives the page (a reload, also the one after a crashed page), in the window's sessionStorage. draft-handoff.ts makes
// it and reads it; here it is only written, shortly after typing pauses or every 2 seconds while it goes on, and at once for anything else, never at a key. The
// words and each picture have an entry of their own, so a pause in typing writes no picture again, and LIST names them all by terminal, with each picture's
// length: what belongs to a terminal is found without its card. Whatever the storage refuses is left out: a picture then counts as missing.
// The box and the messages that were refused or wait (kept), all whole, go to main with it, for a start of the app: that has no sessionStorage of before, and
// localStorage is on disk only later. What main kept before is there until this page has taken it: main hears nothing of a terminal before that (told).
import { wayTo, wordsOn } from '../../shared/room-types.ts';
import type { AttachedFile, KeptPicture, KeptTarget, ReturnedDraft, TypedDraft } from '../../shared/types';
import type { MessageQuote } from '../reading/feed-parts';
import type { KeptClip } from './draft-clip.ts';
import type { NativeBridge } from './native-bridge.ts';

const LIST = 'agentrix:drafts', WORDS = 'agentrix:drafts:', PICTURE = 'agentrix:draft-picture:';
const PAUSE = 400, MOST_PAUSES = 5;
// The characters the pictures of all terminals take at most: four of the largest a box takes, and well within what Electron lets a page store, so they never
// push out words.
const PICTURE_ROOM = 32_000_000;

type Listed = Record<string, Record<string, number>>;
type Pictured = { images: string[]; missing?: number };
type Kept = { id: string; text: string; quote: MessageQuote | null; images: string[]; clip?: KeptClip; files?: AttachedFile[];
  targets: readonly KeptTarget[]; missing?: number; nobody?: true; gone?: string[];
  from?: { send: number; ways: readonly string[] }; kept?: true } & Pick<ReturnedDraft, 'reading' | 'notRead' | 'unread' | 'stands' | 'why' | 'doubt'>;
// What main has of a draft's video: its facts, and its pictures as those of the draft are (KeptPicture), the cover first.
export type WithClip = { clip?: Omit<KeptClip, 'images'> & { pictures: KeptPicture[] } };
// typed: what main kept of the box, until it finds its place (draft-handoff.ts placeTyped).
// Its pictures are here as every draft's are.
export type TypedWords = Omit<TypedDraft, 'returned' | 'pictures'> & { images: string[]; clip?: KeptClip };
type Copy = { box: Kept; unsent: readonly Kept[]; sends: readonly { roomId: string; messageId: string; left?: true; ways: ReadonlyArray<readonly [string, string]> }[]; revision: number; typed?: TypedWords };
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

// What main has for a start of the app (electron/app/typed-drafts.cjs): the box and the refused or waiting messages, with their pictures and whom they are for.
// MESSAGE_ROOM: the longest message there is, with the `!` of a command. One an earlier start left, or one that was sent and waits (kept), may be that long, and main keeps it whole.
const TYPED_ROOM = 100_000, MESSAGE_ROOM = 262_145;
// What a message that came back is kept with: why, by who refused it ('': the lead), and doubt, by who may have it. Main's word on a send is gone by the next start, so
// the doubt is said here, with the room's message by which a member's is settled then (room). Null for one that is not kept: a refused "!" line may have run before its call failed, and what the room recorded as refused by its members is offered there again.
function wordOf(terminalId: string, { text, from, why = {}, doubt = {} }: Kept, sends: Copy['sends']): Pick<ReturnedDraft, 'why' | 'doubt' | 'room'> | null {
  const send = from && sends[from.send], refused = Object.entries(why), unsure = !send ? Object.entries(doubt)
    : send.ways.flatMap(([way, state]) => state === 'unknown' && from.ways.includes(way) ? [[way, doubt[way] ?? '']] : []);
  if (!refused.length && !unsure.length) return {};
  const left = text.startsWith('!') ? [] : send && wordsOn(terminalId, send.roomId) ? refused.filter(([way]) => !way) : refused;
  return left.length || unsure.length ? { ...(left.length && { why: Object.fromEntries(left) }), ...(unsure.length && { doubt: Object.fromEntries(unsure) }),
    ...(send && !send.left && unsure.some(([way]) => way) && { room: send.roomId }) } : null;
}
// The id a draft has on the disk: of one the lead may have, that of the message it was, which main knows it by, also where main kept the same message itself.
const idOnDisk = ({ id, from }: Pick<Kept, 'id' | 'from'>, sends: Copy['sends']) =>
  from?.ways.includes('') && sends[from.send].ways.some(([way, state]) => !way && state === 'unknown') ? sends[from.send].messageId : id;
// The way of whoever a draft is for: none for the lead, a member's seat, or the run of the copy the owner chose.
export const wayOf = ({ lead, seat, copy }: KeptTarget) => lead ? '' : wayTo(copy ?? { seat });
// The pictures main has of each terminal's drafts, by the picture: it gets each whole once. One it is told nothing of any more it drops.
const given = new Map<string, Map<string, string>>();
type Waiting = Omit<ReturnedDraft, 'pictures'> & { images: string[]; clip?: KeptClip };
type Words = Omit<Waiting, 'id'>;
const saysAny = ({ text, quote, images, clip, files, missing, reading, notRead, targets }: { text: string; quote: unknown; images: readonly string[]; clip?: unknown; files?: readonly unknown[];
  missing?: number; reading?: number; notRead?: number; targets?: readonly unknown[] }) =>
  !!(text || quote || images.length || clip || files?.length || missing || reading || notRead || targets?.length);
// A draft with all that is kept of it, what it lacks and why it stands among that; a refused message for whoever refused it. None where it is not kept: one the owner
// sent again, which waits (stands), is kept whatever became of it before.
function whole(terminalId: string, draft: Kept, sends: Copy['sends']): Waiting | null {
  const { text, quote, images, clip, files, missing, reading, notRead, unread, stands, nobody, gone } = draft, word = wordOf(terminalId, draft, sends) ?? (stands ? {} : null);
  if (!word || !saysAny(draft) && !(draft.kept && unread) || text.length + (quote ? quote.who.length + quote.excerpt.length : 0) > (draft.kept || word.doubt ? MESSAGE_ROOM : TYPED_ROOM)) return null;
  const { why, doubt } = word, those = { ...why, ...doubt };
  const targets = draft.targets.filter(target => !draft.from || !(why || doubt) || Object.hasOwn(those, wayOf(target)))
    .map(({ seat, name, lead, copy }): KeptTarget => ({ seat, name, ...(lead && { lead }), ...(copy && { copy }) }));
  return { id: idOnDisk(draft, sends), text, quote, images, ...(clip && { clip }), ...(files && { files }), ...(missing && { missing }), ...(reading && { reading }), ...(notRead && { notRead }), ...(unread && { unread }),
    ...(stands && { stands }), ...(nobody && { nobody }), ...(gone && { gone }), ...(targets.length && { targets }), ...word };
}
function named(terminalId: string, box: Words, messages: readonly Waiting[]) {
  const had = given.get(terminalId), now = new Map<string, string>();
  const pictureOf = (data: string): KeptPicture => {
    const known = now.get(data) ?? had?.get(data), name = known ?? crypto.randomUUID();
    now.set(data, name);
    return known ? { name } : { name, data };
  };
  const filed = <T extends Words>({ images, clip, ...draft }: T) => ({ ...draft, ...(images.length && { pictures: images.map(pictureOf) }), ...(clip && { clip: clipFile(clip) }) });
  const clipFile = ({ images, ...facts }: KeptClip) => ({ ...facts, pictures: images.map(pictureOf) });
  const kept = { ...filed(box), ...(messages.length && { returned: messages.map(message => filed(message)) }) };
  given.set(terminalId, now);
  return kept;
}
// The pictures main brought are its own, unless this page told it of others meanwhile.
export function hasPictures(terminalId: string, drafts: ReadonlyArray<{ pictures?: KeptPicture[] } & WithClip>) {
  if (!given.has(terminalId)) given.set(terminalId, new Map(drafts.flatMap(({ pictures = [], clip }) => [...pictures, ...clip?.pictures ?? []]
    .flatMap(({ name, data }) => data ? [[data, name] as const] : []))));
}
function typedIn(terminalId: string, { box, unsent, sends, revision, typed: before }: Copy): TypedDraft | null {
  const said = whole(terminalId, box, sends), returned = unsent.flatMap((draft): Waiting | [] => (draft.why || draft.kept) && whole(terminalId, draft, sends) || []);
  const wordsOf = ({ id, text, quote, images, clip, files, missing, reading, notRead, unread, nobody, gone, targets, why, doubt, room }: Words & { id?: string }): Words & { id?: string } =>
    ({ text, quote, images, clip, files, missing, reading, notRead, unread, nobody, gone, targets, why, ...(doubt && { id, doubt, ...(room && { room }) }) });
  const waits = before && saysAny(before) ? wordsOf(before) : null;
  if (said && waits) returned.push({ id: crypto.randomUUID(), ...waits });
  const words = said ? wordsOf(said) : waits;
  if (!words && !returned.length) return null;
  return { ...named(terminalId, words ?? { text: '', quote: null, images: [] }, returned), revision, ...(!said && waits && { at: before!.at }) };
}
let main: Pick<NativeBridge, 'keepTyped'> | null = null;
// told: the terminals main may hear of, all of them once its answer is in (toldAll); untold: what waits for that, null for one that is gone.
const told = new Set<string>(), untold = new Map<string, Read | null>();
let everyTold = false;
export const keepWith = (bridge: NonNullable<typeof main>) => { main = bridge; };
export const isTold = (terminalId: string) => everyTold || told.has(terminalId);
export const tellOf = (terminalId: string) => { told.add(terminalId); };
// unheld: the pictures (by name) main says it does not have, for want of room or a write that failed. Each is offered whole again once another one goes, from whatever
// terminal; freed counts those times, for an answer that was on its way then.
const unheld = new Map<string, { terminalId: string; read: Read }>();
let freed = 0;
function tellMain(terminalId: string, read: Read | null) {
  if (!isTold(terminalId)) { untold.set(terminalId, read); return; }
  untold.delete(terminalId);
  const had = [...given.get(terminalId)?.values() ?? []], typed = main?.keepTyped ? read && typedIn(terminalId, read(terminalId)) : null;
  if (!typed) given.delete(terminalId);
  const answer = main?.keepTyped?.(terminalId, typed), now = [...given.get(terminalId)?.values() ?? []], offered = now.filter(name => !had.includes(name)), at = freed;
  if (read && offered.length) void Promise.resolve(answer).then(held => {
    if (!held?.ok) return;
    const wanted = [...given.get(terminalId)?.values() ?? []];
    for (const name of offered) if (wanted.includes(name) && !held.value.includes(name)) unheld.set(name, { terminalId, read });
    if (freed !== at) offerAgain();
  }, () => {});
  if (had.filter(name => !now.includes(name) && !unheld.delete(name)).length) { freed++; offerAgain(); }
}
function offerAgain() {
  const again = [...unheld], whose = new Map(again.map(([, { terminalId, read }]) => [terminalId, read]));
  unheld.clear();
  for (const [name, { terminalId }] of again) for (const [picture, known] of given.get(terminalId) ?? []) if (known === name) given.get(terminalId)!.delete(picture);
  for (const [terminalId, read] of whose) tellMain(terminalId, read);
}
export function tellAll() {
  everyTold = true;
  for (const [terminalId, read] of [...untold]) tellMain(terminalId, read);
}

function write(terminalId: string, read: Read) {
  const storage = store(), copy = { ...read(terminalId), told: isTold(terminalId) };
  tellMain(terminalId, read);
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
  tellMain(terminalId, null);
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
  });
  pictures.set(terminalId, found);
  // A page that ended before it had main's words left a copy without them.
  if (copy.told) told.add(terminalId);
  return copy;
}
