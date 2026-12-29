// The times and texts agy recorded of a conversation, for the history an owner's session replays. Loaded for that alone: a role replays
// nothing, and its bundle on an SSH server has no room.
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { parseTimestamp, normalizeMatchText } = require('./events.cjs');

const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024;
const TRANSCRIPT_EVENT_CAP = 4000;

async function readTranscriptFile(file, stat) {
  const start = stat.size > TRANSCRIPT_TAIL_BYTES ? stat.size - TRANSCRIPT_TAIL_BYTES : 0;
  return readTranscriptLines(fsSync.createReadStream(file, { encoding: 'utf8', start }), start > 0);
}

async function readTranscriptLines(source, skipFirst) {
  const lines = createInterface({ input: source, crlfDelay: Infinity });
  const events = [];
  let firstAt = null, lastAt = null;
  const push = entry => {
    events.push(entry);
    if (events.length >= TRANSCRIPT_EVENT_CAP + 2000) events.splice(0, events.length - TRANSCRIPT_EVENT_CAP);
  };
  try {
    for await (const line of lines) {
      if (skipFirst) { skipFirst = false; continue; }
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const at = parseTimestamp(row?.created_at ?? row?.createdAt ?? row?.timestamp ?? row?.at);
      if (at === null) continue;
      if (firstAt === null || at < firstAt) firstAt = at;
      if (lastAt === null || at > lastAt) lastAt = at;
      if (row.type === 'USER_INPUT') push({ kind: 'user-message', at, text: normalizeMatchText(row.content) });
      else if (row.type === 'PLANNER_RESPONSE') {
        if (Array.isArray(row.tool_calls)) {
          for (const call of row.tool_calls) push({ kind: 'tool', at, tool: typeof call?.name === 'string' ? call.name : '' });
        }
        if (typeof row.content === 'string' && row.content.trim()) push({ kind: 'agent-message', at, text: normalizeMatchText(row.content) });
      }
    }
  } catch { return { events: [], firstAt: null, lastAt: null }; }
  finally { lines.close(); source.destroy(); }
  return { events, firstAt, lastAt };
}

// `dir`: the folder of the conversation in its profile, or null.
async function readReplayTranscript(dir) {
  if (!dir) return null;
  const dirStat = await fs.lstat(dir).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  const logsDir = path.join(dir, '.system_generated', 'logs');
  let fallbackStat = dirStat;
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const file = path.join(logsDir, name);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    if (fallbackStat === dirStat) fallbackStat = stat;
    const parsed = await readTranscriptFile(file, stat);
    if (parsed.events.length || parsed.firstAt !== null) {
      return { ...parsed, mtimeMs: stat.mtimeMs, birthtimeMs: stat.birthtimeMs };
    }
  }
  return { events: [], firstAt: null, lastAt: null, mtimeMs: fallbackStat.mtimeMs, birthtimeMs: fallbackStat.birthtimeMs };
}

module.exports = { readReplayTranscript, readTranscriptLines, ...require('./older-pages.cjs') };
