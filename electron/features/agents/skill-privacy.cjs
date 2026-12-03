// Skills are committed and pushed with the project. Remove personal data and secrets before they leave the machine.
const fs = require('node:fs/promises');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const { scrubText } = require('../../shared/privacy-scrub.cjs');

const EXTENSIONS = new Set(['', '.md', '.txt', '.json', '.yaml', '.yml', '.toml', '.sh', '.ps1', '.py', '.js', '.cjs', '.mjs', '.ts']);
const MAX_BYTES = 1024 * 1024;

async function scrubSkills(folder, context = {}) {
  const changed = [];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  async function walk(directory) {
    const stat = await fs.lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || ['node_modules', '.git'].includes(entry.name)) continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) { await walk(file); continue; }
      if (!entry.isFile() || !EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      const stat = await fs.lstat(file);
      if (stat.isSymbolicLink() || stat.size > MAX_BYTES) continue;
      const bytes = await fs.readFile(file);
      if (bytes.length > MAX_BYTES || bytes.some(byte => byte < 9 || byte === 11 || (byte > 13 && byte < 32))) continue;
      let original;
      try { original = decoder.decode(bytes); } catch { continue; }
      const result = scrubText(original, context);
      if (result.text === original) continue;
      await fs.writeFile(file, result.text, 'utf8');
      changed.push({ file: path.relative(folder, file).split(path.sep).join('/'), findings: result.findings });
    }
  }
  try { await walk(folder); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return changed;
}

module.exports = { scrubText, scrubSkills };
