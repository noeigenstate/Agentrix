// The answer to a question that is on its way. A question stands in the left column and in its conversation, each with its own buttons: once one of them has sent an
// answer, the others are shut too, so nothing is sent twice.
const busy = new Set<string>(), done = new Set<string>(), refusals = new Map<string, string>(), shown = new Map<string, number>(), listeners = new Set<() => void>();
const tell = () => listeners.forEach(listener => listener());
// Taken, a question stays shut while it still stands anywhere; main lists it again if the answer did not get through after all.
function letGo(id: string) {
  if (shown.has(id) || !done.has(id)) return;
  done.delete(id); busy.delete(id);
}

export const answering = (id: string) => busy.has(id);
/** Why the last answer to the question was refused. It stands here until the next one is sent: the card it was sent from may be folded by then. */
export const refusalOf = (id: string) => refusals.get(id) ?? null;
export function forgetRefusals(waits: (id: string) => boolean) {
  for (const id of refusals.keys()) if (!waits(id)) refusals.delete(id);
}
export function followAnswering(id: string, listener: () => void) {
  listeners.add(listener);
  shown.set(id, (shown.get(id) ?? 0) + 1);
  return () => {
    listeners.delete(listener);
    const left = shown.get(id)! - 1;
    if (left) shown.set(id, left); else { shown.delete(id); letGo(id); }
  };
}

type Answered = { ok: true } | { ok: false; error: string };
const refused = (failure: unknown): Answered => ({ ok: false, error: failure instanceof Error ? failure.message : String(failure) });
/** Runs the call unless another one for this question is on its way or was taken. Returns why it was refused, else nothing. */
export async function answerOnce(id: string, call: () => Promise<Answered>): Promise<string | undefined> {
  if (busy.has(id)) return;
  busy.add(id); refusals.delete(id); tell();
  const result = await call().catch(refused);
  if (result.ok) { done.add(id); letGo(id); return; }
  busy.delete(id); refusals.set(id, result.error); tell();
  return result.error;
}
