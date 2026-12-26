const fs = require('node:fs/promises');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const { claudeConfigDir } = require('../../claude-sessions.cjs');
const { containedFile } = require('../../session-files.cjs');

// Claude Code keeps an output over its own limit in a file of the session's tool-results folder and gives the model a note with
// the file's path and the first 2 KB. The model reads that note; the owner's screen shows the file.
const NOTE = /^<persisted-output>\nOutput too large \([^)\n]*\)\. Full output saved to: ([^\n]+)\n\nPreview \(first [^)\n]*\):\n([\s\S]+)\n<\/persisted-output>([\s\S]*)$/;
// What the screen shows of one output, in characters, and the bytes that hold it: three for the widest character, and a margin
// so that a secret the end of the read cuts in two lies past what is shown.
const DISPLAY = 60000, READ_BYTES = DISPLAY * 4;

// The note of one tool result, or null. A shell call that comes with its structured result has the path from there only: a
// command that prints such a note itself has none. Any other result may have written the note itself, so its file is opened only when
// it is named by the result's own call.
function savedNote(message, block, shell) {
  const { content } = block, text = typeof content === 'string' ? content : content?.length === 1 ? content[0].text : null;
  const match = typeof text === 'string' && NOTE.exec(text);
  if (!match) return null;
  const result = message.tool_use_result ?? message.toolUseResult;
  const file = shell && result && typeof result === 'object' && 'stdout' in result ? result.persistedOutputPath
    : path.parse(match[1]).name === block.tool_use_id ? match[1] : null;
  return typeof file === 'string' ? { file, preview: match[2].replace(/\n\.\.\.$/, ''), rest: match[3] } : null;
}

// The start of the saved file, `cut` where it goes on, or null for the preview to stay: only a plain file directly in the
// tool-results folder of the message's own session, reached through no link, that begins with the preview the note shows.
async function readSaved(message, note) {
  const projects = path.join(claudeConfigDir(), 'projects'), session = message.session_id ?? message.sessionId;
  if (!path.isAbsolute(note.file)) return null;
  const [, owner, folder, name, ...deeper] = path.relative(projects, note.file).split(path.sep);
  if (!session || owner !== session || folder !== 'tool-results' || deeper.length || !/^[\w-]+\.(?:txt|json)$/.test(name)) return null;
  let file;
  try {
    // Before it is opened as well: opening a link or a pipe already has effects.
    if (!await containedFile(projects, note.file, { exact: true })) return null;
    file = await fs.open(note.file, 'r');
    if (!await containedFile(projects, note.file, { file, exact: true })) return null;
    const { bytesRead, buffer } = await file.read(Buffer.alloc(READ_BYTES), 0, READ_BYTES, 0);
    const cut = bytesRead < (await file.stat()).size;
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(buffer.subarray(0, bytesRead), { stream: cut });
    // Claude Code leaves blank first lines out of the preview; a byte-order mark may be in it or not.
    const starts = [text, text.replace(/^\s*\n/, ''), text.replace(/^\ufeff/, '')];
    return starts.some(start => start.startsWith(note.preview)) ? { text, cut, rest: note.rest } : null;
  } catch { return null; } finally { await file?.close().catch(() => {}); }
}

module.exports = { DISPLAY, savedNote, readSaved };
