// What a run-mode switch would carry from the reading view's box (its handoff offer) changes exactly when this key does. A picture is offered as
// itself once that has arrived, else as its thumbnail, and each arrives once, from nothing: so it counts by its own id and which of them it has,
// never by its bytes, and a keystroke with pictures attached serialises no picture data. A carried message counts by its id and words, as it never
// changes once kept.
export type OfferedPicture = { id: number; src: string; original?: string };
export type OfferedMessage = { clientMessageId: string; text: string; images?: string[] };

export function offerKey(draft: string, pictures: readonly OfferedPicture[], unwritten: readonly OfferedMessage[], queued: boolean) {
  return JSON.stringify([draft, pictures.filter(picture => picture.original || picture.src).map(picture => [picture.id, !!picture.original]),
    unwritten.map(message => [message.clientMessageId, message.text, message.images?.length ?? 0]), queued]);
}
