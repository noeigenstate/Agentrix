const fs = require('node:fs');
const path = require('node:path');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { setAccountKey } = require('./codex-account-usage.cjs');

// Persists one 32-byte random master key in userData (owner-only) so Claude and Codex account scopeIds stay stable
// across restarts in the same profile without sharing raw identifiers or keys across profiles, logs or CLI envs.
const ACCOUNT_KEY_FILE = 'account-scope.key';
const KEY_HEX = /^[a-f\d]{64}$/;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const validStat = (stat, platform, uid) => stat.isFile() && stat.size === 64
  && (platform === 'win32' || (uid == null || stat.uid === uid) && !(stat.mode & 0o077));
const deriveKey = (masterHex, domain) => createHmac('sha256', Buffer.from(masterHex, 'hex')).update(domain).digest();

let currentClaudeKey = randomBytes(32);
const claudeAccountKey = () => currentClaudeKey;

function readPersistedKey(file, { files, platform, uid }) {
  let fd;
  try {
    const stat = files.lstatSync(file);
    if (!validStat(stat, platform, uid)) return null;
    fd = files.openSync(file, 'r');
    const openStat = files.fstatSync(fd);
    if (!sameFile(stat, openStat) || !validStat(openStat, platform, uid)) return null;
    const buffer = Buffer.alloc(65);
    const bytes = files.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes !== 64) return null;
    const text = buffer.toString('utf8', 0, bytes);
    return KEY_HEX.test(text) ? text : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { files.closeSync(fd); } catch {}
  }
}

function writePersistedKey(file, key, { files, platform }) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    files.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    files.writeFileSync(temporary, key, { flag: 'wx', mode: 0o600, flush: true });
    if (platform !== 'win32') files.chmodSync(temporary, 0o600);
    files.renameSync(temporary, file);
  } catch {
    try { files.rmSync(temporary, { force: true }); } catch {}
  }
}

function configureAccountKey(directory, { files = fs, platform = process.platform, uid = process.getuid?.(), setCodexKey = setAccountKey } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    currentClaudeKey = randomBytes(32);
    setCodexKey(randomBytes(32).toString('hex'));
    return;
  }
  const file = path.join(directory, ACCOUNT_KEY_FILE);
  let master = readPersistedKey(file, { files, platform, uid });
  if (!master) {
    master = randomBytes(32).toString('hex');
    writePersistedKey(file, master, { files, platform });
  }
  currentClaudeKey = deriveKey(master, 'claude-account-scope-v1');
  setCodexKey(deriveKey(master, 'codex-account-scope-v1').toString('hex'));
}

module.exports = { ACCOUNT_KEY_FILE, claudeAccountKey, configureAccountKey };
