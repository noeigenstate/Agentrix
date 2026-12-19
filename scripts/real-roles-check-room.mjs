// What the real-model role walk-through (real-roles-check.mjs) does in the isolated window and reads back from it: the owner's
// messages typed into the group chat composer, and the room, run and lead-conversation records the app keeps for them.
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const pictureFile = new URL('../tests/fixtures/real-roles/picture.svg', import.meta.url);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ended = run => !!run && (run.endedAt != null || ['done', 'failed', 'ended', 'stopped'].includes(run.state));

// Polls until check gives a value, or gives null at the deadline: a scene records a timeout as a finding, never retries.
export async function waitUntil(check, { timeout = 240000, every = 2000 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(every);
  }
}

// One preload method by its dotted name; main's { ok, value } answers are unwrapped.
export async function ipc(page, name, ...args) {
  const result = await page.evaluate(async ([name, args]) => {
    const parts = name.split('.'), owner = parts.slice(0, -1).reduce((o, key) => o[key], window.agentrix);
    return owner[parts.at(-1)](...args);
  }, [name, args]);
  if (result && typeof result === 'object' && 'ok' in result && Object.keys(result).length <= 3) {
    if (!result.ok) throw new Error(result.error || name + ' 被拒绝');
    return result.value;
  }
  return result;
}

export function roomOf(ctx) {
  const { projectId, terminalId } = ctx;
  return {
    entries: async () => (await ipc(ctx.page, 'room.entries', projectId, terminalId))?.entries ?? [],
    members: async () => (await ipc(ctx.page, 'room.members', projectId, terminalId)) ?? [],
    run: runId => ipc(ctx.page, 'runView', projectId, runId),
    lead: () => ipc(ctx.page, 'nativeSession.snapshot', terminalId),
    routing: () => ipc(ctx.page, 'routingSeats', projectId, terminalId),
  };
}

// The words every block of a room entry carries, for reading what a role or the owner said.
export const wordsOf = entry => (entry?.blocks ?? []).map(block => block.text ?? block.summary ?? block.answer ?? block.question ?? '')
  .filter(Boolean).join('\n');
export const speakerSeat = entry => entry?.speaker?.seatId ?? entry?.speaker?.seat ?? null;

// Draws the fixture picture into a PNG and hands it to the composer as a paste event; the system clipboard is never used.
async function pastePicture(box) {
  const svg = await fs.readFile(pictureFile, 'utf8');
  await box.evaluate(async (el, svg) => {
    const image = new Image(), canvas = Object.assign(document.createElement('canvas'), { width: 240, height: 160 });
    image.src = 'data:image/svg+xml;base64,' + btoa(svg);
    await image.decode();
    canvas.getContext('2d').drawImage(image, 0, 0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png')), data = new DataTransfer();
    data.items.add(new File([blob], 'picture.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, svg);
  await box.page().locator('.reading-attachments .reading-user-image img').waitFor();
}

// The owner types into the lead pane's composer, marks each named member from the @ list, and sends. Without names it goes to the lead.
export async function ownerSay(ctx, text, { to = [], picture = false } = {}) {
  const { page } = ctx, box = page.locator('.reading-composer textarea').first();
  await box.waitFor({ timeout: 30000 });
  if (picture) await pastePicture(box);
  for (const name of to) {
    await box.fill('@');
    await page.locator('.reading-member').filter({ hasText: name }).first().click();
    await page.locator('.reading-mention-target').filter({ hasText: name }).first().waitFor();
  }
  await box.fill(text);
  const at = Date.now();
  await page.locator('.reading-send').first().click();
  await page.waitForFunction(() => !document.querySelector('.reading-composer textarea')?.value, null, { timeout: 15000 }).catch(() => {});
  return at;
}

// The room's record of an owner message to roles, once main has written each target's receipt.
export function ownerEntry(room, text) {
  return waitUntil(async () => (await room.entries()).findLast(entry => entry.speaker?.kind === 'owner' && wordsOf(entry).includes(text)
    && entry.deliveries?.length && entry.deliveries.every(item => item.status !== 'sending')), { timeout: 60000, every: 1000 });
}

export const runEnded = (room, runId, timeout = 300000) => runId ? waitUntil(async () => {
  const run = await room.run(runId);
  return ended(run) ? run : null;
}, { timeout, every: 3000 }) : Promise.resolve(null);

export const runStarted = (room, runId, timeout = 120000) => runId ? waitUntil(async () => {
  const run = await room.run(runId);
  return run && !ended(run) && (run.steps?.length || run.state === 'running') ? run : null;
}, { timeout, every: 2000 }) : Promise.resolve(null);

// The lead has finished its turn: the native conversation is idle and holds a newer answer than `after`.
export function leadIdle(room, after, timeout = 360000) {
  return waitUntil(async () => {
    const snap = await room.lead();
    const answered = (snap?.events ?? []).some(event => event.type === 'item.upsert' && event.payload?.kind === 'assistant-message'
      && (event.occurredAtMs ?? event.receivedAtMs ?? 0) > after);
    return snap && ['idle', 'ready'].includes(snap.state) && answered ? snap : null;
  }, { timeout, every: 3000 });
}

// The lead conversation's messages as the model saw them: kind, who and words.
export function leadMessages(snapshot) {
  const items = new Map();
  for (const event of snapshot?.events ?? []) {
    if (event.type !== 'item.upsert' && event.type !== 'item.delta') continue;
    const id = event.itemId ?? event.eventId, item = items.get(id) ?? { id, kind: event.payload?.kind ?? null, text: '', at: event.occurredAtMs };
    if (event.type === 'item.upsert') {
      item.kind = event.payload?.kind ?? item.kind;
      const content = event.payload?.content ?? {};
      const text = content.text ?? content.output ?? content.command ?? (content.tool ? content.tool + ' ' + JSON.stringify(content.input ?? '') : '');
      if (text) item.text = String(text);
    } else item.text += event.payload?.text ?? '';
    items.set(id, item);
  }
  return [...items.values()];
}

// Every project memory database in the isolated profile, its tables' row counts and the newest rows of run, task and talk tables.
export async function memoryFacts(profile) {
  const found = [];
  const walk = async dir => {
    for (const item of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const file = path.join(dir, item.name);
      if (item.isDirectory() && !['backups', 'Cache', 'Code Cache', 'GPUCache'].includes(item.name)) await walk(file);
      else if (item.isFile() && item.name.endsWith('.db')) found.push(file);
    }
  };
  await walk(profile);
  return found.map(file => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => row.name);
      const rows = Object.fromEntries(tables.filter(name => /run|task|talk|deliver|room/i.test(name)).map(name => [name,
        db.prepare(`SELECT * FROM "${name}" ORDER BY rowid DESC LIMIT 6`).all().map(row => Object.fromEntries(Object.entries(row)
          .map(([key, value]) => [key, typeof value === 'string' && value.length > 400 ? value.slice(0, 400) + '…' : value])))]));
      return { file: path.relative(profile, file), tables, rows };
    } catch (error) { return { file: path.relative(profile, file), error: error.message }; }
    finally { db.close(); }
  });
}

export async function visibleText(page) {
  return page.locator('body').innerText().catch(() => '');
}
