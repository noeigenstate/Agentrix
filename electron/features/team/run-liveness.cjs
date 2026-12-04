const fs = require('node:fs');
const path = require('node:path');

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'ESRCH' ? false : null; }
}

// Null means the registration is absent. An unreadable registration leaves the result unknown.
function readRunRegistration(board, id, { files = fs, validate = () => true } = {}) {
  if (!board || typeof id !== 'string' || !/^[\w.-]{1,160}$/.test(id)) return undefined;
  try {
    const file = path.join(board, `${id}.json`), stat = files.lstatSync(file);
    if (!stat.isFile() || stat.size > 65536) return undefined;
    const entry = JSON.parse(files.readFileSync(file, 'utf8'));
    return entry?.id === id && validate(entry) ? entry : undefined;
  } catch (error) {
    return error.code === 'ENOENT' ? null : undefined;
  }
}

function runLiveness(board, id, { isAlive = processAlive, missing = false, ...options } = {}) {
  const entry = readRunRegistration(board, id, options);
  return entry === null ? missing : entry === undefined ? null : isAlive(entry.pid);
}

module.exports = { processAlive, runLiveness };
