// One native GUI check at a time across workers (AGENTS.md): wrap each Electron launch, or a whole run of suites, in withGuiLock.
// The lock is a file created exclusively under .test-output; a run touches it every minute, and one untouched for 5 was left by a crashed run.
// Waiting processes each keep a ticket in gui-queue, named after when they asked and rewritten at every look: only the
// earliest one still looking tries for the lock. Versions before the queue try without a ticket, so the lock file alone
// decides who holds it; they look every 5 seconds, and the first in the queue looks far more often.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const output = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.test-output');
const LOCK = path.join(output, 'gui-probe.lock');
const QUEUE = path.join(output, 'gui-queue');
const STALE = 5 * 60 * 1000;
const LOOK = 500;
const SILENT = 10_000;
const SETTLE = 250;

const age = file => Date.now() - fs.statSync(file).mtimeMs;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function holder() {
  try { return fs.readFileSync(LOCK, 'utf8'); } catch { return ''; }
}

// A holder's child processes (a smoke started by ci-preflight's GUI step) inherit AGENTRIX_GUI_LOCK, the held lock's text:
// they already own the GUI, and waiting on their parent's lock, which it keeps fresh, would never end.
const held = () => !!process.env.AGENTRIX_GUI_LOCK && holder() === process.env.AGENTRIX_GUI_LOCK;

// A ticket not rewritten for SILENT is passed over; its process, if it looks again, has its old place back.
function placeOf(ticket) {
  return 1 + fs.readdirSync(QUEUE).filter(name => {
    if (name >= ticket) return false;
    const file = path.join(QUEUE, name);
    try {
      const silent = age(file);
      if (silent > STALE) fs.unlinkSync(file);
      return silent < SILENT;
    } catch { return false; }
  }).length;
}

// Another process may clear the abandoned lock and take its own between the look and the removal, so the file is moved
// aside and looked at again: a fresh one goes back.
function clearAbandoned(ticket) {
  const aside = `${LOCK}.${ticket}`;
  try {
    if (age(LOCK) <= STALE) return;
    fs.renameSync(LOCK, aside);
    try { if (age(aside) <= STALE) fs.linkSync(aside, LOCK); } finally { fs.unlinkSync(aside); }
  } catch {}
}

// Windows refuses a name for a moment while the file just removed from it is still open somewhere: tried again for a second.
async function create(text) {
  for (let tries = 10; ; await pause(100)) {
    try { fs.writeFileSync(LOCK, text, { flag: 'wx' }); return true; }
    catch (error) {
      if (error.code === 'EEXIST') return false;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || !--tries) throw error;
    }
  }
}

async function take(owner) {
  const ticket = `${Date.now()}-${randomUUID()}`, file = path.join(QUEUE, ticket);
  let said = '';
  try {
    for (;; await pause(LOOK)) {
      fs.mkdirSync(QUEUE, { recursive: true });
      // A ticket that cannot be rewritten for a moment (a virus scanner has it open) is rewritten at the next look.
      try { fs.writeFileSync(file, `${owner} pid ${process.pid}\n`); } catch {}
      const place = placeOf(ticket);
      if (place === 1) {
        clearAbandoned(ticket);
        const text = `${owner} ${new Date().toISOString()}\n`;
        if (await create(text)) {
          // A process of an older version that had just seen an abandoned lock may remove this one instead.
          await pause(SETTLE);
          if (holder() === text) {
            if (said) console.error('GUI lock: your turn');
            return text;
          }
        }
      }
      // An older version writes the time it asked, not the time it got the lock.
      const [, who, since] = holder().match(/^(.*) (\S+)\n$/) || [];
      const news = `GUI lock: held by ${who} since ${since}; place ${place} in the queue`;
      if (who && news !== said) console.error(said = news);
    }
  } finally { try { fs.unlinkSync(file); } catch {} }
}

export async function withGuiLock(owner, run) {
  if (held()) return run();
  const text = await take(owner);
  const fresh = setInterval(() => { try { const now = new Date(); if (holder() === text) fs.utimesSync(LOCK, now, now); } catch {} }, 60_000);
  const previous = process.env.AGENTRIX_GUI_LOCK;
  process.env.AGENTRIX_GUI_LOCK = text;
  try { return await run(); } finally {
    clearInterval(fresh); try { if (holder() === text) fs.unlinkSync(LOCK); } catch {}
    if (previous === undefined) delete process.env.AGENTRIX_GUI_LOCK; else process.env.AGENTRIX_GUI_LOCK = previous;
  }
}
