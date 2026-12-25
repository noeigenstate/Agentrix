// Long answers are parsed in a worker, one at a time. A parse that takes too long is stopped (the worker is replaced), and one
// whose worker fails ends at once; either gives null, and is not kept, so the same text asked again is parsed again. Results
// are kept for texts seen recently, so a conversation shown again is not parsed again: KEPT of them at most and CHARACTERS in all, their texts included,
// since they outlive the conversations they were made for.
const TIMEOUT = 2000, KEPT = 300, CHARACTERS = 2_000_000;
// A Markdown block the agent shows (a file's content, a draft) is laid out like the answer around it, up to limit characters. The worker
// parses those of a long answer with it (markdown.worker.ts), so the window only looks them up (parsedDocument).
export const DOCUMENTS = { language: /^(?:markdown|md|mdx)$/i, limit: 20000 };
type Job = { id: number; text: string; softBreaks: boolean; done: (html: string | null) => void };
type Parsed = { id: number; html: string | null; documents?: Map<string, string> };
let worker: Worker | null = null, running: (Job & { timer: ReturnType<typeof setTimeout> }) | null = null, sequence = 0;
const queue: Job[] = [];
function recent() {
  const held = new Map<string, string>();
  let size = 0;
  const drop = (key: string) => { const html = held.get(key); if (html !== undefined) { held.delete(key); size -= key.length + html.length; } };
  return { get: (key: string) => held.get(key), drop, keep(key: string, html: string) {
    drop(key); held.set(key, html); size += key.length + html.length;
    // The newest stays, whatever its size.
    for (const oldest of held.keys()) { if (oldest === key || held.size <= KEPT && size <= CHARACTERS) break; drop(oldest); }
  } };
}
const results = recent(), documents = recent();

const cacheKey = (text: string, softBreaks: boolean) => `${softBreaks ? 's' : 'h'}${text}`;
function settle(html: string | null, found?: Map<string, string>) {
  const done = running!; clearTimeout(done.timer); running = null;
  if (html !== null) results.keep(cacheKey(done.text, done.softBreaks), html);
  for (const [source, parsed] of found ?? []) documents.keep(source, parsed);
  done.done(html); start();
}
function fail() {
  worker?.terminate(); worker = null;
  settle(null);
}
function start() {
  if (running || !queue.length) return;
  const job = queue.shift()!;
  if (!worker) {
    worker = new Worker(new URL('./markdown.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<Parsed>) => { if (running && event.data.id === running.id) settle(event.data.html, event.data.documents); };
    worker.onerror = () => { if (running) fail(); };
  }
  running = { ...job, timer: setTimeout(fail, TIMEOUT) };
  worker.postMessage({ id: job.id, text: job.text, softBreaks: job.softBreaks, documents: DOCUMENTS });
}

// The HTML marked makes of text (not yet sanitized), or null when it could not be made in time.
export function parseMarkdown(text: string, softBreaks = false): Promise<string | null> {
  const key = cacheKey(text, softBreaks), html = results.get(key);
  if (html !== undefined) { results.keep(key, html); return Promise.resolve(html); }
  return new Promise(done => { queue.push({ id: ++sequence, text, softBreaks, done }); start(); });
}
export const parsedMarkdown = (text: string, softBreaks = false) => results.get(cacheKey(text, softBreaks));
// A version of a streaming answer that a longer one replaced is never shown again; kept, each such prefix would hold a slot of the cache.
export const forgetMarkdown = (text: string, softBreaks = false) => { results.drop(cacheKey(text, softBreaks)); };
// The HTML of a Markdown block a long answer showed, as the worker parsed it with the answer.
export const parsedDocument = (source: string) => documents.get(source);
