// Hotwords bias Qwen3-ASR toward the terms a programmer dictates: built-in terms, the open project's own names and
// the user's list from settings. The recognizer takes them as one comma-separated string.
const fsp = require('node:fs/promises');
const path = require('node:path');

// Their spelling here wins over any other case of the same word.
const BUILTIN_HOTWORDS = ['README', 'Git', 'GitHub', 'bug', 'PR', 'CI', 'SVG', 'PNG', 'JSON', 'TypeScript', 'JavaScript', 'React',
  'Electron', 'API', 'IPC', 'SSH', 'MCP', 'CLI', 'npm test', 'Claude', 'Codex', 'Antigravity', 'Kapelo', 'Agentrix', 'Windows', 'macOS', 'Linux'];
const CANONICAL = new Map(BUILTIN_HOTWORDS.map(word => [word.toLowerCase(), word]));
const MAX_WORDS = 40, MAX_LENGTH = 380, MAX_WORD = 40, MAX_DEPENDENCIES = 6, MAX_FILE = 256 * 1024;

// Commas (either width), enumeration commas, semicolons and line breaks separate words; a comma inside a word would
// split it in the recognizer's list anyway.
function splitHotwords(text) {
  return typeof text === 'string' ? text.split(/[,，、;；\r\n]+/) : [];
}

async function readSmall(filename) {
  try { return (await fsp.stat(filename)).size <= MAX_FILE ? await fsp.readFile(filename, 'utf8') : ''; } catch { return ''; }
}

const unscoped = name => typeof name === 'string' ? name.replace(/^@[^/]+\//, '') : null;

// The folder name, the checked-out branch and package.json's name, version and first few dependencies. Anything
// unreadable is skipped: hotwords only improve recognition and never stop it.
async function projectHotwords(projectPath) {
  if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath)) return [];
  const words = [path.basename(projectPath)];
  const branch = (await readSmall(path.join(projectPath, '.git', 'HEAD'))).match(/^ref: refs\/heads\/(.+)$/m);
  if (branch) words.push(branch[1].trim());
  try {
    const metadata = JSON.parse(await readSmall(path.join(projectPath, 'package.json')));
    const dependencies = metadata.dependencies && typeof metadata.dependencies === 'object' ? Object.keys(metadata.dependencies) : [];
    words.push(unscoped(metadata.name), metadata.version, ...dependencies.filter(name => !name.startsWith('@types/')).slice(0, MAX_DEPENDENCIES).map(unscoped));
  } catch { }
  return words.filter(word => typeof word === 'string');
}

// Earlier groups win the limited room. Case-insensitive duplicates are dropped and a built-in term keeps its spelling.
function mergeHotwords(groups) {
  const seen = new Set(), words = [];
  let length = 0;
  for (const value of groups.flat()) {
    if (words.length >= MAX_WORDS) break;
    if (typeof value !== 'string') continue;
    const word = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(), key = word.toLowerCase();
    const added = (words.length ? 1 : 0) + word.length;
    if (!word || word.length > MAX_WORD || seen.has(key) || length + added > MAX_LENGTH) continue;
    seen.add(key); words.push(CANONICAL.get(key) || word); length += added;
  }
  return words.join(',');
}

// hotwords: the window's words for this recording; settingsHotwords: the user's list from settings.
async function buildHotwords({ projectPath, hotwords, settingsHotwords } = {}) {
  const given = Array.isArray(hotwords) ? hotwords.flatMap(splitHotwords) : [];
  return mergeHotwords([given, splitHotwords(settingsHotwords), await projectHotwords(projectPath).catch(() => []), BUILTIN_HOTWORDS]);
}

module.exports = { BUILTIN_HOTWORDS, MAX_WORDS, MAX_LENGTH, splitHotwords, projectHotwords, mergeHotwords, buildHotwords };
