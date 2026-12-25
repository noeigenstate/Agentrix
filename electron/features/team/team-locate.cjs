// Main's team lookup: Git runs off the event loop. The helper keeps team.cjs's synchronous projectTeam.
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile: nodeExecFile } = require('node:child_process');
const { teamAt } = require('./team.cjs');

const COMMON_DIR_TTL_MS = 30000, GIT_TIMEOUT_MS = 10000;
const GIT_ENV_OVERRIDES = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_DISCOVERY_ACROSS_FILESYSTEM']);
const TRACKED_GIT_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM'];
const statSig = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.birthtimeMs}`;
const hasGitEnvOverride = () => Object.keys(process.env).some(key => GIT_ENV_OVERRIDES.has(key.toUpperCase()));
const normDir = value => (process.platform === 'win32' ? value.toLowerCase() : value);

function gitEnvSignature() {
  const found = {};
  for (const key of Object.keys(process.env)) {
    const upper = key.toUpperCase();
    if (TRACKED_GIT_ENV.includes(upper)) found[upper] = process.env[key] ?? '';
  }
  return JSON.stringify(TRACKED_GIT_ENV.map(name => (name in found ? found[name] : null)));
}

function hasSpecialConfig(text) {
  if (text.includes('\0')) return true;
  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] === '#' || line[0] === ';') continue;
    if (line[0] === '[') {
      const match = /^\[([A-Za-z0-9.-]+)(?:[ \t]+("(?:\\.|[^"\\])*"))?\][ \t]*(.*)$/.exec(line);
      if (!match) return true;
      section = match[1].toLowerCase();
      if (section === 'include' || section === 'includeif' || section.startsWith('includeif.')) return true;
      if (match[2] && (section === 'core' || section === 'extensions')) return true;
      const tail = match[3];
      if (tail && tail[0] !== '#' && tail[0] !== ';') return true;
      continue;
    }
    if (!section) return true;
    const kv = /^([A-Za-z][A-Za-z0-9-]*)(?:[ \t]*=[ \t]*(.*))?$/.exec(line);
    if (!kv) return true;
    const key = kv[1].toLowerCase(), value = kv[2];
    if (section === 'core' && key === 'bare') {
      if (value === undefined || !/^false[ \t]*$/i.test(value)) return true;
    } else if (section === 'core' && key === 'worktree') {
      return true;
    } else if (section === 'extensions' && key === 'worktreeconfig') {
      return true;
    }
    if (value !== undefined) {
      let inQuote = false;
      for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (ch === '\\') { if (i + 1 === value.length) return true; i++; continue; }
        if (ch === '"') inQuote = !inQuote;
        else if (!inQuote && (ch === '#' || ch === ';')) break;
      }
      if (inQuote) return true;
    }
  }
  return false;
}

async function gitCeilingSet() {
  const raw = process.env.GIT_CEILING_DIRECTORIES;
  if (!raw) return null;
  const parts = raw.split(path.delimiter);
  if (parts.some(part => !part || !path.isAbsolute(part))) return false;
  const set = new Set();
  for (const part of parts) {
    set.add(normDir(path.resolve(part)));
    try { set.add(normDir(await fs.realpath(part))); } catch {}
  }
  return set;
}

async function lstatInfo(target) {
  try { return await fs.lstat(target); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function ownedByCurrentUser(stats) {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return true;
  const uid = process.getuid();
  return stats.every(info => info && info.uid === uid);
}

async function looksLikeGitDir(dir) {
  const head = await lstatInfo(path.join(dir, 'HEAD'));
  if (!head?.isFile()) return false;
  const [objects, commondir] = await Promise.all([lstatInfo(path.join(dir, 'objects')), lstatInfo(path.join(dir, 'commondir'))]);
  return Boolean(objects?.isDirectory() || commondir?.isFile());
}

async function readDotGitLinks(dir, dotGit, dotStat) {
  let gitDir = dotGit, gitInfo = dotStat, commonDir = dotGit, commonInfo = dotStat;
  let commonFile = null, cfInfo = null;
  if (dotStat.isFile()) {
    if (!dotStat.size || dotStat.size > 8192) return null;
    const match = /^gitdir:[ \t]*([^\r\n]+)/.exec(await fs.readFile(dotGit, 'utf8'));
    if (!match) return null;
    gitDir = path.resolve(dir, match[1].trim());
    gitInfo = await lstatInfo(gitDir);
    if (!gitInfo?.isDirectory()) return null;
    commonDir = gitDir; commonInfo = gitInfo;
    commonFile = path.join(gitDir, 'commondir');
    cfInfo = await lstatInfo(commonFile);
    if (cfInfo) {
      if (!cfInfo.isFile() || cfInfo.size > 8192) return null;
      const rel = (await fs.readFile(commonFile, 'utf8')).replace(/[\r\n]+$/, '');
      if (rel) { commonDir = path.resolve(gitDir, rel); commonInfo = await lstatInfo(commonDir); }
    }
    if (!commonInfo?.isDirectory()) return null;
  } else if (!dotStat.isDirectory()) {
    return null;
  }
  return { gitDir, gitInfo, commonDir, commonInfo, commonFile, cfInfo };
}

async function resolveCommonFromDotGit(dir, dotGit, dotStat) {
  const links = await readDotGitLinks(dir, dotGit, dotStat);
  if (!links) return null;
  const { gitDir, gitInfo, commonDir, commonInfo, commonFile, cfInfo } = links;
  const configPath = path.join(commonDir, 'config');
  const [dirInfo, head, objects, refs, configInfo] = await Promise.all([
    lstatInfo(dir), lstatInfo(path.join(gitDir, 'HEAD')), lstatInfo(path.join(commonDir, 'objects')),
    lstatInfo(path.join(commonDir, 'refs')), lstatInfo(configPath),
  ]);
  if (!dirInfo?.isDirectory() || !head?.isFile() || !objects?.isDirectory() || !refs?.isDirectory() || !configInfo?.isFile()) return null;
  const owners = cfInfo ? [dirInfo, dotStat, gitInfo, cfInfo, commonInfo] : [dirInfo, dotStat, gitInfo, commonInfo];
  if (!ownedByCurrentUser(owners)) return null;
  if (hasSpecialConfig(await fs.readFile(configPath, 'utf8'))) return null;
  const common = await fs.realpath(commonDir);
  return {
    status: 'found', common,
    meta: {
      dotGit, dotGitSig: statSig(dotStat), gitDir, gitDirSig: statSig(gitInfo),
      commonFile, commonFileSig: cfInfo ? statSig(cfInfo) : null,
      configPath, configSig: statSig(configInfo),
    },
  };
}

async function commonOfFiles(real, envSig) {
  if (hasGitEnvOverride()) return null;
  const ceilings = await gitCeilingSet();
  if (ceilings === false) return null;
  try {
    const between = [];
    for (let dir = real, parent; ; dir = parent) {
      const dotGit = path.join(dir, '.git');
      const dotStat = await lstatInfo(dotGit);
      if (dotStat) {
        const found = await resolveCommonFromDotGit(dir, dotGit, dotStat);
        return found ? { ...found, meta: { ...found.meta, between, envSig } } : null;
      }
      if (await looksLikeGitDir(dir)) return null;
      between.push(dir);
      parent = path.dirname(dir);
      if (parent === dir || ceilings?.has(normDir(parent))) return { status: 'outside_git', common: null };
    }
  } catch { return null; }
}

async function buildGitCacheMeta(real, common, envSig) {
  if (hasGitEnvOverride() || gitEnvSignature() !== envSig) return null;
  const ceilings = await gitCeilingSet();
  if (ceilings === false) return null;
  try {
    const between = [];
    for (let dir = real, parent; ; dir = parent) {
      const dotGit = path.join(dir, '.git');
      const dotStat = await lstatInfo(dotGit);
      if (dotStat) {
        const links = await readDotGitLinks(dir, dotGit, dotStat);
        if (!links || await fs.realpath(links.commonDir) !== common) return null;
        const configPath = path.join(links.commonDir, 'config');
        const configInfo = await lstatInfo(configPath);
        if (!configInfo?.isFile() || gitEnvSignature() !== envSig) return null;
        return {
          envSig, between, dotGit, dotGitSig: statSig(dotStat),
          gitDir: links.gitDir, gitDirSig: statSig(links.gitInfo),
          commonFile: links.commonFile, commonFileSig: links.cfInfo ? statSig(links.cfInfo) : null,
          configPath, configSig: statSig(configInfo),
        };
      }
      between.push(dir);
      if (normDir(dir) === normDir(common)) {
        const headPath = path.join(common, 'HEAD'), configPath = path.join(common, 'config');
        const [headInfo, configInfo] = await Promise.all([lstatInfo(headPath), lstatInfo(configPath)]);
        if (!headInfo?.isFile() || !configInfo?.isFile() || gitEnvSignature() !== envSig) return null;
        return { envSig, between, commonDir: common, headPath, headSig: statSig(headInfo), configPath, configSig: statSig(configInfo) };
      }
      parent = path.dirname(dir);
      if (parent === dir || ceilings?.has(normDir(parent))) return null;
    }
  } catch { return null; }
}

async function isCacheMetaValid(meta, envSig) {
  if (!meta) return true;
  if (meta.envSig !== envSig) return false;
  const checks = [];
  if (meta.dotGit) checks.push(lstatInfo(meta.dotGit));
  if (meta.configPath) checks.push(lstatInfo(meta.configPath));
  if (meta.headPath) checks.push(lstatInfo(meta.headPath));
  if (meta.gitDir && meta.gitDir !== meta.dotGit) checks.push(lstatInfo(meta.gitDir));
  if (meta.commonFile) checks.push(lstatInfo(meta.commonFile));
  if (meta.commonDir) checks.push(lstatInfo(meta.commonDir));
  for (const dir of meta.between) checks.push(lstatInfo(path.join(dir, '.git')));
  const results = await Promise.all(checks);
  let i = 0;
  if (meta.dotGit) {
    const dotInfo = results[i++];
    if (!dotInfo || statSig(dotInfo) !== meta.dotGitSig) return false;
  }
  if (meta.configPath) {
    const configInfo = results[i++];
    if (!configInfo?.isFile() || statSig(configInfo) !== meta.configSig) return false;
  }
  if (meta.headPath) {
    const headInfo = results[i++];
    if (!headInfo?.isFile() || statSig(headInfo) !== meta.headSig) return false;
  }
  if (meta.gitDir && meta.gitDir !== meta.dotGit) {
    const gitInfo = results[i++];
    if (!gitInfo?.isDirectory() || statSig(gitInfo) !== meta.gitDirSig) return false;
  }
  if (meta.commonFile) {
    const cfInfo = results[i++];
    if (meta.commonFileSig ? (!cfInfo?.isFile() || statSig(cfInfo) !== meta.commonFileSig) : Boolean(cfInfo)) return false;
  }
  if (meta.commonDir) {
    const commonInfo = results[i++];
    if (!commonInfo?.isDirectory()) return false;
  }
  for (; i < results.length; i++) if (results[i]) return false;
  return true;
}

// Only Git's common directory is remembered, by the directory's real path for 30 s. Whether the team folder exists is
// checked on every lookup, so a team the helper has just created is found at once; unsuccessful Git lookups are never kept.
// Registration asks for details; existing readers still get the team or null from this same lookup.
// execFile has node:child_process's signature, so a test can delay or fail Git.
function createTeamLocator({ execFile = nodeExecFile, now = Date.now } = {}) {
  const commons = new Map(), pending = new Map();
  const useFileProbe = execFile === nodeExecFile;
  const commonOfGit = (cwd, real, envSig) => new Promise(resolve => execFile('git', ['rev-parse', '--git-common-dir'],
    { cwd, encoding: 'utf8', windowsHide: true, timeout: GIT_TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } }, (error, stdout, stderr) => {
      if (error) {
        const outside = error.code === 128 && !error.killed && !error.signal
          && /^fatal: not a git repository \(or any of the parent directories\): \.git(?:\r?\n|$)/.test(String(stderr || ''));
        resolve({ status: outside ? 'outside_git' : 'git_error', common: null }); return;
      }
      const directory = String(stdout || '').trim();
      if (!directory) { resolve({ status: 'git_error', common: null }); return; }
      fs.realpath(path.resolve(cwd, directory)).then(async common => {
        const meta = useFileProbe ? await buildGitCacheMeta(real, common, envSig) : null;
        resolve({ status: 'found', common, meta });
      }, () => resolve({ status: 'git_error', common: null }));
    }));
  const commonOf = async (cwd, real, envSig) => (useFileProbe && await commonOfFiles(real, envSig)) || commonOfGit(cwd, real, envSig);
  async function resolveCommon(cwd) {
    let real;
    try { real = await fs.realpath(cwd); } catch { return { status: 'git_error', common: null }; }
    const envSig = useFileProbe ? gitEnvSignature() : '';
    let cached = commons.get(real);
    if (cached && now() - cached.at < COMMON_DIR_TTL_MS && useFileProbe) {
      const valid = cached.envSig === envSig && (!cached.settled || await (cached.validating ??= isCacheMetaValid(cached.meta, envSig)
        .catch(() => false).finally(() => { cached.validating = null; })));
      if (!valid) {
        if (commons.get(real) === cached) commons.delete(real);
        cached = null;
      }
    }
    if (!cached || now() - cached.at >= COMMON_DIR_TTL_MS) {
      const entry = { at: now(), envSig, settled: false, meta: null, common: null };
      entry.common = commonOf(cwd, real, envSig).then(res => {
        entry.settled = true;
        entry.meta = res.meta || null;
        if (useFileProbe && (!res.common || !res.meta) && commons.get(real) === entry) commons.delete(real);
        return res;
      });
      commons.set(real, cached = entry);
    }
    const resolved = await cached.common.catch(() => ({ status: 'git_error', common: null }));
    if (!resolved.common && commons.get(real) === cached) commons.delete(real);
    return resolved;
  }
  async function lookup(cwd, details) {
    const key = normDir(path.resolve(cwd));
    let inflight = pending.get(key);
    if (!inflight) {
      inflight = resolveCommon(cwd).finally(() => { if (pending.get(key) === inflight) pending.delete(key); });
      pending.set(key, inflight);
    }
    const { status, common } = await inflight;
    if (!common) return { status, common: null, team: null };
    try {
      const team = teamAt(common, cwd);
      if (details && team && !(await fs.stat(team.board)).isDirectory()) return { status: 'no_team', common, team: null };
      return { status: team ? 'found' : 'no_team', common, team };
    } catch (error) { return { status: ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'no_team' : 'git_error', common, team: null }; }
  }
  return async function locateTeam(cwd, { details = false } = {}) {
    const result = await lookup(cwd, details);
    return details ? result : result.team;
  };
}

const locateTeam = createTeamLocator();

module.exports = { locateTeam, createTeamLocator };
