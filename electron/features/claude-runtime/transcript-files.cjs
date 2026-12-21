const fs = require('node:fs/promises');
const streams = require('node:fs');
const readline = require('node:readline');
const path = require('node:path');
const os = require('node:os');
const { messageText, promptText, rememberClaudeSource, claudeSessionSource } = require('../../prompt-queue.cjs');
const { containedFile } = require('../../session-files.cjs');

const SESSION_ID = /^[\w-]{1,100}$/;
const READ_BUDGET = 256 * 1024;
const claudeConfigDir = (env = process.env) => path.resolve(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
// Claude replaces each non-ASCII-alphanumeric character, including each CJK character, separately.
const encodeClaudeCwd = cwd => cwd.replace(/[^A-Za-z0-9]/gu, '-');
const root = home => path.join(home, 'projects');
const projectFolder = (cwd, home) => path.join(root(home), encodeClaudeCwd(cwd));
const pathKey = folder => process.platform === 'win32' ? folder.toLowerCase() : folder;

function projectIdentity(cwd, identities) {
  const folder = path.resolve(cwd);
  if (!identities.has(folder)) {
    const resolved = fs.realpath(folder).then(async name => {
      // Let the volume decide whether different spellings, including short names and case, are the same directory.
      const { dev, ino } = await fs.stat(name, { bigint: true });
      return { name, key: ino ? `${dev}:${ino}` : pathKey(name) };
    }).catch(async error => {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      const parent = path.dirname(folder);
      const name = parent === folder ? folder : path.join((await projectIdentity(parent, identities)).name, path.basename(folder));
      return { name, key: pathKey(name) };
    });
    identities.set(folder, resolved);
  }
  return identities.get(folder);
}

async function projectScope(cwd, home) {
  const identities = new Map(), project = await projectIdentity(cwd, identities);
  const folders = new Set([projectFolder(cwd, home), projectFolder(project.name, home)]);
  const unc = /^[\\/]{2}(?!\?[\\/][A-Za-z]:[\\/])/;
  async function matches(recorded) {
    if (!recorded || !path.isAbsolute(recorded) || process.platform === 'win32' && unc.test(recorded) && !unc.test(project.name)) return false;
    return (await projectIdentity(recorded, identities).catch(() => null))?.key === project.key;
  }
  return { folders, matches };
}

const declaredCwd = record => typeof record?.cwd === 'string' && record.cwd || null;

async function recordedProject(filename, limit = Infinity) {
  const input = streams.createReadStream(filename, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const cwd = declaredCwd(record);
      if (cwd) return cwd;
      if (--limit === 0) break;
    }
  } finally { lines.close(); input.destroy(); }
  return null;
}

// One ownership probe per project directory, shared by concurrent card mounts.
// Directory changes invalidate the probe; transcript growth alone needs no rescan.
const folderOwners = new Map(), OWNER_LIMIT = 2048;
async function folderOwner(folder, root) {
  const stat = await fs.stat(folder);
  const stamp = [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs].join(':');
  if (folderOwners.get(folder)?.stamp === stamp) return folderOwners.get(folder).value;
  const value = (async () => {
    const entries = await fs.readdir(folder, { withFileTypes: true });
    const sample = entries.find(entry => entry.isFile() && entry.name.endsWith('.jsonl') && SESSION_ID.test(entry.name.slice(0, -6)));
    if (!sample) return null;
    const filename = await containedFile(root, path.join(folder, sample.name), { exact: true });
    return filename ? recordedProject(filename, 32) : null;
  })();
  const cached = { stamp, value }; folderOwners.set(folder, cached);
  if (folderOwners.size > OWNER_LIMIT) folderOwners.delete(folderOwners.keys().next().value);
  try {
    const cwd = await value;
    // Empty/partial first records can become readable without a directory change.
    if (!cwd && folderOwners.get(folder) === cached) folderOwners.delete(folder);
    return cwd;
  } catch (error) { if (folderOwners.get(folder) === cached) folderOwners.delete(folder); throw error; }
}
async function aliasFolders(project, home) {
  const directory = root(home), result = [];
  let directories;
  try { directories = (await fs.readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => path.join(directory, entry.name)); }
  catch (error) { if (error.code === 'ENOENT') return result; throw error; }
  // Bound outstanding filesystem reads when many cards mount together.
  for (let i = 0; i < directories.length; i += 16) {
    const matching = await Promise.all(directories.slice(i, i + 16).map(async folder => {
      if (project.folders.has(folder)) return null;
      try {
        const recorded = await folderOwner(folder, directory);
        return await project.matches(recorded) ? folder : null;
      } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }));
    result.push(...matching.filter(Boolean));
  }
  return result;
}
async function findClaudeSession(cwd, id, home = claudeConfigDir(), { strict = false, onMismatch } = {}) {
  if (typeof id !== 'string' || !SESSION_ID.test(id)) return null;
  const project = await projectScope(cwd, home);
  async function find(folders) {
    for (const folder of folders) {
      const filename = await containedFile(root(home), path.join(folder, id + '.jsonl'), { exact: strict });
      if (!filename) continue;
      const recorded = await recordedProject(filename);
      if (!recorded || await project.matches(recorded)) return filename;
      onMismatch?.();
    }
    return null;
  }
  return await find(project.folders) || find(await aliasFolders(project, home));
}

function promptTitle(record) {
  if (record?.type !== 'user' || promptText(record.message?.content, record) === null) return '';
  const text = messageText(record.message?.content).trim();
  if (!text || /<(?:command-|local-command-)[^>]*>/i.test(text) || /^(?:\[?Caveat:|\[?local.command caveat)/i.test(text)) return '';
  return Array.from(text.replace(/\s+/g, ' ')).slice(0, 120).join('');
}

async function sessionSummary(filename, id, project) {
  const file = await fs.open(filename, 'r');
  try {
    const stat = await file.stat(), buffer = Buffer.alloc(Math.min(stat.size, READ_BUDGET));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    // Discard a truncated last line, including a partially read UTF-8 character.
    const complete = bytesRead < stat.size ? buffer.subarray(0, Math.max(0, buffer.lastIndexOf(10, bytesRead - 1) + 1)) : buffer.subarray(0, bytesRead);
    let title = '', messages = 0, unownedSdk = false, recorded = null;
    for (const line of complete.toString('utf8').split('\n')) {
      try {
        const record = JSON.parse(line);
        recorded ??= declaredCwd(record);
        if (record.turnOrigin === 'sdk' && record.entrypoint !== 'agentrix-sdk' && claudeSessionSource(record) !== 'gui') unownedSdk = true;
        if (record.type === 'user' || record.type === 'assistant') messages++;
        if (!title) title = promptTitle(record);
      } catch { /* malformed/partial JSONL is not a session title */ }
    }
    // The first declaration can be on a line larger than the title budget.
    if (!recorded && bytesRead < stat.size) recorded = await recordedProject(filename);
    if (recorded && !await project.matches(recorded)) return null;
    // Exact for small files; extrapolate the user+assistant record density for larger ones.
    if (stat.size > bytesRead && complete.length) messages = Math.round(messages * stat.size / complete.length);
    return unownedSdk && !title ? null : { id, updatedAt: stat.mtimeMs, title, messages };
  } finally { await file.close(); }
}

// The project record is the authority for role sessions across restarts: main supplies `cwd → Promise<session ids>`.
// Until it answers, or when it cannot, the sessions this process saw roles start are still known (rememberClaudeSource).
let workerSessions = async () => [];
function useWorkerSessions(lookup) { workerSessions = lookup; }

async function listClaudeSessions(cwd, currentId = null, home = claudeConfigDir()) {
  const roles = await Promise.resolve().then(() => workerSessions(cwd)).catch(() => []);
  for (const id of Array.isArray(roles) ? roles : []) rememberClaudeSource(id, 'dispatch');
  const project = await projectScope(cwd, home);
  const folders = [...project.folders, ...await aliasFolders(project, home)];
  const candidates = [];
  for (const candidate of folders) {
    let entries;
    try { entries = await fs.readdir(candidate, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      const id = entry.name.replace(/\.jsonl$/, '');
      if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !SESSION_ID.test(id) || id === currentId || claudeSessionSource({ sessionId: id }) === 'dispatch') continue;
      const filename = path.join(candidate, entry.name);
      try { candidates.push({ id, filename, modified: (await fs.stat(filename)).mtimeMs }); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  candidates.sort((a, b) => b.modified - a.modified || a.id.localeCompare(b.id));
  const result = [], seen = new Set();
  for (const item of candidates) {
    if (seen.has(item.id)) continue;
    try {
      const filename = await containedFile(root(home), item.filename, { exact: true });
      if (!filename) continue;
      const summary = await sessionSummary(filename, item.id, project);
      if (summary) { result.push(summary); seen.add(item.id); }
      if (result.length === 30) break;
    }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return result;
}

const sessions = { claudeConfigDir, encodeClaudeCwd, findClaudeSession, listClaudeSessions, useWorkerSessions, promptTitle, READ_BUDGET };
module.exports = { root, sessions };
