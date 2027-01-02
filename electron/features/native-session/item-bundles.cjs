// A role's helper only logs streamed text, and every event costs both processes a message and a write. So the pieces of one item travel
// together about once a second, which still shows in the log's time that the role is alive, and always before the event that follows them.
const SEND_MS = 1000, TEXT_LIMIT = 262144;
const sameItem = (left, right) => ['itemId', 'turnId', 'providerSessionId'].every(key => left[key] === right[key])
  && ['channel', 'index'].every(key => left.payload[key] === right.payload[key]);

function createItemBundles(send) {
  let held = null, timer = null;
  function release() {
    clearTimeout(timer); timer = null;
    if (!held) return;
    const bundle = held, { event, texts } = bundle;
    held = null;
    try { send({ ...event, payload: { ...event.payload, text: texts.join('') } }); }
    catch (error) { held = bundle; throw error; }
  }
  // Text that cannot be sent now stays held: the next event meets the same failure in its own call, not in a timer of the main process.
  function flush() { try { release(); } catch {} }
  function emit(event) {
    const text = event.payload?.text;
    if (event.type !== 'item.delta' || event.replay || typeof text !== 'string') { release(); send(event); return; }
    if (held && (!sameItem(held.event, event) || held.length + text.length > TEXT_LIMIT)) release();
    held ??= { event, texts: [], length: 0 };
    held.texts.push(text);
    held.length += text.length;
    timer ??= setTimeout(flush, SEND_MS);
  }
  return { emit, flush };
}
module.exports = { createItemBundles };
