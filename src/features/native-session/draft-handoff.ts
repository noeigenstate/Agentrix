// The owner's draft across a run-mode switch (contract addendum). The view the session leaves offers its draft (words, pictures, messages main
// has not delivered); once the switch is preparing it goes to main in one answer, and only main's "accepted" shuts the old input — until then
// that input is untouched. The view that takes over finds the draft in its snapshot and puts it in the box. A draft is never sent by this
// file: the words go back to a box, undelivered messages come back as unsent for the owner to take, and a delivered message is not in it at all.
import { useCallback, useEffect, useRef, useState } from 'react';
import { nativeBridge, type NativeDraft, type NativeHandoffReceipt, type SwitchState } from './native-bridge.ts';
import { resolveSwitch, takeHandoff, useNativeEntry } from './native-store.ts';

export type DraftOffer = Omit<NativeDraft, 'version'>;
// A card nobody offers a draft for (the raw terminal has no message box) hands over this one, so its switch is never left waiting for a draft.
const NO_DRAFT: DraftOffer = { text: '', images: [], undelivered: [] };
// Main takes only pictures within its limits (validate.cjs `validImages`, `validHandoff`): these formats, 10 MiB each, eight per message and
// 32 MiB for the whole answer. A picture it would refuse stays in its box, so it cannot stop the whole draft; the box's own pictures come first.
const TRANSFERABLE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_IMAGES = 8, MAX_IMAGE = 10 * 1024 * 1024, MAX_ANSWER = 32 * 1024 * 1024;
// Room for the answer around the draft (`handoff`, `changeId`, `version`); each picture also takes its two quotes and a comma.
const FRAME = 256, PER_IMAGE = 3;
const carriable = (draft: DraftOffer): DraftOffer => {
  const bare = { ...draft, images: [], undelivered: draft.undelivered.map(message => message.images ? { ...message, images: [] } : message) };
  let room = MAX_ANSWER - FRAME - JSON.stringify(bare).length;
  const fit = (images: string[]) => {
    const kept: string[] = [];
    for (const image of images) {
      if (kept.length === MAX_IMAGES || image.length > MAX_IMAGE || image.length + PER_IMAGE > room || !TRANSFERABLE.test(image)) continue;
      kept.push(image); room -= image.length + PER_IMAGE;
    }
    return kept;
  };
  const images = fit(draft.images);
  // A message left with neither words nor pictures is one main would refuse; it stays where it was.
  const undelivered = draft.undelivered.flatMap(message => {
    if (!message.images) return [message];
    const kept = fit(message.images);
    return message.text || kept.length ? [{ ...message, images: kept }] : [];
  });
  return { ...draft, images, undelivered };
};
// Whether two drafts hold the same words, flags and pictures. A picture is a long data URL the box keeps as the same string while the owner
// types, so comparing field by field (=== on each string) costs nothing per key, where serializing the draft copied every picture each time.
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((value, index) => same(value, b[index]));
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
};

// What a view reads and calls. `offer` states the draft as it is now (call it when it changes); `incoming` is a draft waiting for this view,
// `take` hands it over once; `locked` is true while main has the draft and the switch is still going.
export type Handoff = { locked: boolean; offer(draft: DraftOffer): void; incoming: NativeDraft | null; take(): NativeDraft | null };

const receiptOf = (value: unknown): NativeHandoffReceipt | null => {
  const found = value as Partial<NativeHandoffReceipt> | null;
  return typeof found?.changeId === 'number' && typeof found.version === 'number' && typeof found.accepted === 'boolean' ? found as NativeHandoffReceipt : null;
};

export function useHandoff(terminalId: string, sessionId: string | null, switchState: SwitchState | null | undefined, surface?: SwitchState['current'] | null): Handoff {
  const entry = useNativeEntry(terminalId), state = resolveSwitch(switchState, entry);
  const changeId = state?.phase === 'preparing' ? state.changeId : null;
  // Events can arrive before the workspace broadcast changes its runtime id. Use the binding of this change,
  // and retry when that binding catches up rather than waiting for another switch-state event.
  const runtimeId = (entry?.model.switchState?.changeId === state?.changeId ? entry?.model.identity?.runtimeSessionId : null)
    ?? sessionId ?? entry?.model.identity?.runtimeSessionId ?? terminalId;
  // The offered draft is kept in a ref, so typing does not render the parent; each change of it is a new version (main says which it accepted),
  // and only while preparing does a change wake the sender below.
  // `given` is the draft as the view last stated it, so an unchanged one skips the picture checks in `carriable` as well.
  const offered = useRef<{ draft: DraftOffer; given: DraftOffer; version: number }>({ draft: NO_DRAFT, given: NO_DRAFT, version: 0 });
  const preparing = useRef(false), sent = useRef(''), taken = useRef('');
  const [accepted, setAccepted] = useState<number | null>(null), [edits, edited] = useState(0);
  preparing.current = changeId !== null;
  const offer = useCallback((draft: DraftOffer) => {
    const known = offered.current;
    if (same(known.given, draft)) return;
    const next = carriable(draft);
    if (same(known.draft, next)) { offered.current = { ...known, given: draft }; return; }
    offered.current = { draft: next, given: draft, version: known.version + 1 };
    if (preparing.current) edited(count => count + 1);
  }, []);
  // Sent once per version while preparing; one main did not accept is offered again with the next update of the switch. A message refused after
  // main took the draft makes a newer version, which replaces the one it holds: the box is shut by then, so the owner could not send it again.
  useEffect(() => {
    const bridge = nativeBridge(), current = offered.current;
    if (changeId === null || taken.current === `${changeId}/${current.version}` || !bridge) return;
    const key = `${runtimeId}/${changeId}/${current.version}`;
    if (sent.current === key) return;
    sent.current = key;
    void bridge.answer(terminalId, runtimeId, `handoff-${changeId}`, { handoff: { changeId, draft: { version: current.version, ...current.draft } } })
      .then(result => {
        if (sent.current !== key) return;
        const receipt = result.ok ? receiptOf(result.value) : null;
        if (receipt?.accepted && receipt.changeId === changeId && receipt.version === offered.current.version) {
          taken.current = `${changeId}/${receipt.version}`; setAccepted(changeId);
        }
        else if (!receipt?.accepted) sent.current = '';
      }).catch(() => { if (sent.current === key) sent.current = ''; });
  }, [changeId, runtimeId, accepted, state, edits]);
  const locked = !!state && (state.phase === 'preparing' || state.phase === 'switching') && accepted === state.changeId;
  // A snapshot can already contain the outgoing draft while its source is still mounted. Only the committed
  // destination (or the original surface after failure) may take it. An older handoff can arrive during the next change.
  const incoming = entry?.handoff && (!state || (surface == null || surface === state.current)
    && (state.phase === 'stable' || entry.handoff.changeId < state.changeId)) ? entry.handoff.draft : null;
  return { locked, offer, incoming, take: () => incoming ? takeHandoff(terminalId) : null };
}
