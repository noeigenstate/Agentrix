// The marks of a team task's stages made in the main process. STAGE_KINDS (db.cjs) names their kinds and codes; the memory thread checks and stores them.
const { channel } = require('node:diagnostics_channel');

const made = channel('agentrix.stage.mark');
// Far more than any team makes while one write is under way. Past it a record that takes no writes costs marks, not memory.
const WAITING_LIMIT = 1000;

// Notes one mark for the project record of a local folder: { subject, kind, n?, parent?, at, until?, code?, ref?, stats? }. It never throws and the
// caller never waits; with no record open it does nothing.
function markStage(cwd, mark) {
  if (typeof cwd === 'string' && cwd && mark) made.publish({ cwd, mark });
}

// One write is under way at a time and takes all marks of a folder made meanwhile, so a busy record gets fewer and larger writes, without a timer.
// `send` writes a batch and rejects when it is lost; `failed` hears why.
function createMarkBatches(send, failed) {
  const waiting = new Map();
  let isSending = false;
  const next = () => {
    const [entry] = waiting;
    if (!entry) return null;
    waiting.delete(entry[0]);
    return (async () => send(...entry))().catch(failed);
  };
  async function drain() {
    while (waiting.size) await next();
    isSending = false;
  }
  function accept({ cwd, mark }) {
    if (!waiting.has(cwd)) waiting.set(cwd, []);
    const marks = waiting.get(cwd);
    if (marks.length >= WAITING_LIMIT) return;
    marks.push(mark);
    if (isSending) return;
    isSending = true;
    queueMicrotask(drain);
  }
  made.subscribe(accept);
  return {
    // The last batches are handed over at once; later marks are nobody's.
    close() {
      made.unsubscribe(accept);
      while (next());
    },
  };
}

module.exports = { markStage, createMarkBatches };
