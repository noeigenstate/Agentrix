const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const exec = promisify(execFile);
async function execGit(args, cwd) {
  const { stdout } = await exec('git', args, { cwd, timeout: 3000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } });
  return stdout;
}

async function repositoryState(cwd, runGit = execGit, read = run => run()) {
  const git = async args => runGit(args, cwd);
  const list = (...options) => git(['status', '--porcelain=v2', '-z', '--branch', '--ahead-behind', '--untracked-files=normal', ...options]);
  // Newer Git ends the status where a link stands in place of a submodule, unless it is told not to look inside submodules.
  const listChanges = () => list().catch(error => {
    if (!error.message.includes("expected submodule path '")) throw error;
    return list('--ignore-submodules=dirty');
  });
  const [status, withoutRemote] = await Promise.all([
    read(() => listChanges().catch(() => null)),
    read(() => git(['rev-list', '--count', 'HEAD', '--not', '--remotes']).catch(() => null)),
  ]);
  if (typeof status !== 'string') return null;
  const entries = status.split('\0'), files = [], headers = {};
  const pathField = { 1: 8, 2: 9, u: 10, '?': 1 };
  let uncommitted = 0;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.startsWith('# branch.')) {
      const end = entry.indexOf(' ', '# branch.'.length);
      if (end !== -1) headers[entry.slice('# branch.'.length, end)] = entry.slice(end + 1);
      continue;
    }
    const [kind, code] = entry.split(' ', 2), offset = pathField[kind];
    if (!offset) continue;
    const previous = kind === '2' ? entries[++index] : null;
    uncommitted++;
    if (files.length < 40) {
      const file = entry.split(' ').slice(offset).join(' ');
      files.push(`${kind === '?' ? '??' : code.replace(/\./g, '')} ${previous ? previous + ' -> ' : ''}${file}`);
    }
  }
  const unborn = headers.oid === '(initial)', head = unborn ? undefined : headers.oid;
  const branch = headers.head === '(detached)' ? 'detached HEAD' : headers.head;
  const fallback = typeof withoutRemote === 'string' ? withoutRemote.trim() : undefined;
  const unpushed = unborn ? '0' : /^\+(\d+) /.exec(headers.ab)?.[1] ?? fallback;
  return { branch, head, uncommitted, files, unpushed };
}

module.exports = { repositoryState };
