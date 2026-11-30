const { isUtf8 } = require('node:buffer');
const { createHash } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

const MARKDOWN_VIEW = '<!-- Generated project memory. Record findings through Agentrix. Older entries may be in memory.jsonl.*.archive. -->\n';
const trimBlankLines = text => text.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, '');
const optional = error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
};
const regularStamp = info => info?.isFile() ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String).join(':') : null;
const activeLogs = ['journal.jsonl', 'memory.jsonl'];

function legacyKind(name) {
  if (name === 'memory.md' || name === 'memory.legacy.md') return 'markdown';
  const base = activeLogs.find(file => name === file || name.startsWith(file + '.') && /\.archive(?:\.pending)?$/.test(name));
  return base?.slice(0, -6);
}

async function listLegacyFiles(dir) {
  if (!dir || !(await fs.lstat(dir).catch(optional))?.isDirectory()) return [];
  const names = (await fs.readdir(dir).catch(optional) ?? []).filter(legacyKind);
  names.sort((left, right) => Number(activeLogs.includes(left)) - Number(activeLogs.includes(right)) || left.localeCompare(right));
  const files = await Promise.all(names.map(async name => {
    const info = await fs.lstat(path.join(dir, name), { bigint: true }).catch(optional);
    if (!info) return null;
    const stamp = regularStamp(info);
    return { name, kind: legacyKind(name), stamp, ...(stamp ? {} : { reason: 'not_regular' }) };
  }));
  return files.filter(Boolean);
}

async function readLegacyFile(dir, source) {
  const file = { ...source, lines: 0, entries: 0, mapped: 0, retired: 0, missing: 0, malformed: 0 };
  if (file.reason) return file;
  try {
    const handle = await fs.open(path.join(dir, source.name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (regularStamp(await handle.stat({ bigint: true })) !== file.stamp) return { ...file, reason: 'changed' };
      const data = await handle.readFile();
      if (regularStamp(await handle.stat({ bigint: true })) !== file.stamp) return { ...file, reason: 'changed' };
      const text = data.toString('utf8');
      if (!isUtf8(data)) return { ...file, reason: 'invalid_encoding', malformed: 1 };
      return { ...file, text, sha256: createHash('sha256').update(data).digest('hex') };
    } finally { await handle.close(); }
  } catch (error) {
    return { ...file, reason: ['ENOENT', 'ELOOP'].includes(error.code) ? 'changed' : 'read_failed' };
  }
}

function readMarkdownEntries(original) {
  const markdown = original.replace(/^\uFEFF/, '');
  const headings = [...markdown.matchAll(/^(?:### \d{4}-\d{2}-\d{2}(?=[T\s]|$)|## Round\b)[^\r\n]*/gm)];
  const entries = headings.map(({ 0: title, index }, position) => {
    const text = trimBlankLines(markdown.slice(index + title.length, headings[position + 1]?.index));
    const stamp = title.slice(4).split(' · ', 1)[0].replace(' ', 'T');
    const at = Date.parse(/T\d\d:\d\d(?::\d\d)?$/.test(stamp) ? stamp + 'Z' : stamp);
    return { v: 1, type: 'memory.entry', at: Number.isFinite(at) ? at : 0, title, text, source: 'legacy-markdown' };
  });
  const preface = trimBlankLines(markdown.slice(0, headings[0]?.index));
  if (preface) entries.unshift({ v: 1, type: 'memory.entry', at: 0, title: '', text: preface, source: 'legacy-preface' });
  return entries;
}

function generatedMemoryView(rows, lines) {
  const entries = rows.filter(row => row.v === 1 && row.type === 'memory.entry' && Number.isSafeInteger(row.at) && row.at >= 0
    && typeof row.title === 'string' && (typeof row.text === 'string' || row.text && typeof row.text === 'object' && !Array.isArray(row.text)));
  const skipped = lines - entries.length;
  const notice = skipped ? '\n[Skipped ' + skipped + ' unreadable memory rows.]\n' : '';
  const text = MARKDOWN_VIEW + notice + entries.map(row => {
    const title = row.source === 'legacy-markdown' || !row.title ? row.title : '### ' + row.title;
    const body = typeof row.text === 'string' ? row.text : JSON.stringify(row.text);
    return '\n' + [title, body].filter(Boolean).join('\n\n') + '\n';
  }).join('');
  return { text, entries: entries.length };
}

module.exports = { MARKDOWN_VIEW, listLegacyFiles, readLegacyFile, regularStamp, legacyKind, readMarkdownEntries, generatedMemoryView };
