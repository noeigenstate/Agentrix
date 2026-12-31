// Which test files still have a proven pass. A pass is remembered under a key of everything the file can depend on;
// whatever cannot be proven to stay within a list of files is keyed by the whole project instead.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildCatalog, filesUnder, globalChange } from '../affected-tests-core.mjs';
import { git } from '../affected-tests.mjs';

const VERSION = 1;
export const RUNNER_ARGS = ['--test', '--test-concurrency=4'];
export const memoryFile = root => path.join(root, '.test-output', 'test-memory.json');
const digest = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const SOURCE = /\.(?:[cm]?js|tsx?)$/;
const TEXT = /\.(?:[cm]?js|tsx?|json|py|sh|ps1|cmd|cs)$/;

// ---- The project's files

// Git ignores the programs the build puts beside their source, yet tests start them: these folders are listed in full.
const BUILT = ['electron', 'src', 'integration', 'scripts', 'tests', 'native'];

export function snapshot(root) {
  const list = args => git(['ls-files', '-z', ...args], root).split('\0').filter(Boolean);
  const tracked = list(['--cached']), files = new Map(), texts = new Map();
  for (const file of new Set([...tracked, ...list(['--others', '--exclude-standard']), ...BUILT.flatMap(folder => filesUnder(root, folder))])) {
    const full = path.join(root, file), stat = fs.statSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    const content = stat.isDirectory() ? Buffer.from('folder') : fs.readFileSync(full);
    files.set(file, { hash: digest(content), stamp: `${stat.mtimeMs} ${stat.size}` });
    if (TEXT.test(file)) texts.set(file, content.toString('utf8'));
  }
  return { files, texts, state: digest([git(['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'], root), tracked]) };
}

// Paths written, added or removed between two snapshots; a file changed and changed back has a new stamp.
export function changedBetween(before, after) {
  return [...new Set([...before.files.keys(), ...after.files.keys()])].filter(file => {
    const a = before.files.get(file), b = after.files.get(file);
    return a?.hash !== b?.hash || a?.stamp !== b?.stamp;
  });
}

// ---- The environment

// Read by Node, the system or the programs tests start, whether or not our files name them.
const ALWAYS = new RegExp(`^(?:${['PATH', 'PATHEXT', 'NODE_.*', 'GIT_.*', 'LC_.*', 'LANG', 'LANGUAGE', 'TZ', 'TE?MP', 'TMPDIR', 'USER(?:PROFILE|NAME)?', 'HOMEDRIVE',
  'HOMEPATH', '(?:LOCAL)?APPDATA', 'PROGRAM.*', 'COMMONPROGRAM.*', 'XDG_.*', 'SHELL', 'COMSPEC', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'OS', '.*_PROXY', 'TERM',
  'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'CI'].join('|')})$`);

// The variables that count for these texts: the ones above, those named, and those under a named prefix ("AGENTRIX_").
function environment(env, words) {
  const prefixes = [...words].filter(word => word.endsWith('_'));
  return Object.keys(env).filter(name => {
    const upper = name.toUpperCase();
    return ALWAYS.test(upper) || words.has(upper) || prefixes.some(prefix => upper.startsWith(prefix));
  }).sort().map(name => [name, env[name]]);
}

// ---- What one test file depends on

const OUTSIDE = /['"`](?:node:)?(?:child_process|cluster|worker_threads|inspector|net|https?|http2|tls|dgram|esbuild|vite|node-pty|playwright(?:-core)?)(?:\/[\w-]+)?['"`]|getBuiltinModule/;
const ANCHOR = /\b(?:__dirname|__filename|import\.meta|process\.cwd|require\.resolve|createRequire|module\.(?:paths|filename))\b/;
const COMPUTED = /\b(?:require|import)\(\s*(?!\s|['"])/;
const ANCHORED = new RegExp([String.raw`(?:path\.)?(?:join|resolve)\(\s*__dirname((?:\s*,\s*(?:'[^'\n]*'|"[^"\n]*"))+)\s*\)`,
  String.raw`(?:require\.resolve|new URL)\(\s*('[^'\n]+'|"[^"\n]+")\s*(?:,\s*import\.meta\.url\s*)?\)`].join('|'), 'g');
// Loaders that read exactly the project file their caller names, and what it imports. Their callers are checked for
// names that are not whole files. One that starts to look files up by itself has to leave this list.
const LOADERS = new Set(['hook-harness', 'load-with-stubs', 'css-rules', 'source-structure', 'source-syntax'].map(name => `tests/helpers/${name}.cjs`));

// Files `text` names from its own folder, and the text without those names.
function namedFromHere(file, text, files) {
  const found = [], rest = text.replace(ANCHORED, (whole, parts, single) => {
    const names = [...(parts ?? single).matchAll(/'([^']*)'|"([^"]*)"/g)].map(match => match[1] ?? match[2]);
    if (!parts && !names[0].startsWith('.')) return whole.startsWith('require') ? "''" : whole; // a package: the lockfile covers it
    const target = path.posix.join(path.posix.dirname(file), ...names).split('?')[0];
    if (!files.has(target)) return whole;
    found.push(target);
    return "''";
  });
  return { found, rest };
}

function projectNames(files) {
  const roots = new Set([...files.keys()].map(file => file.includes('/') ? `${file.split('/')[0]}/` : file));
  const pattern = [...roots].map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (name.endsWith('/') ? '[^\'"`\\n]*' : '')).join('|');
  return new RegExp(`['"\`](?:\\./)?(${pattern})(?=['"\`])`, 'g');
}

// { files } the test can depend on, or { reason } why that list cannot be known.
function inputsOf(test, catalog, { files, texts }, names) {
  const inputs = new Set(), queue = [test];
  while (queue.length) {
    const file = queue.pop();
    if (inputs.has(file)) continue;
    inputs.add(file);
    if (!SOURCE.test(file)) continue;
    queue.push(...catalog.dependencies.get(file) ?? []);
    if (LOADERS.has(file)) continue;
    const text = texts.get(file);
    if (text === undefined) return { reason: `${file} is not among the project's files` };
    if (OUTSIDE.test(text)) return { reason: `can start programs or use the network (${file})` };
    const { found, rest } = namedFromHere(file, text, files);
    queue.push(...found);
    if (ANCHOR.test(rest)) return { reason: `can look up project files by place (${file})` };
    if (!/^(?:tests|scripts)\//.test(file)) continue; // the map declares the computed loads of product files
    if (COMPUTED.test(rest)) return { reason: `loads code by a computed name (${file})` };
    for (const [, name] of file.startsWith('tests/') ? text.matchAll(names) : []) {
      if (!files.has(name)) return { reason: `names "${name}", not one project file (${file})` };
      queue.push(name);
    }
  }
  return { files: inputs };
}

// keyOf(test): { key, files } for a precise key, { key, reason } for one over the whole project, { always, reason } for none.
export function createKeys(root, env, project) {
  const { files, texts } = project;
  const words = file => texts.get(file)?.match(/\b[A-Z][A-Z0-9_]+\b/g) ?? [];
  const contents = list => [...list].sort().map(file => [file, files.get(file)?.hash ?? null]);
  const installed = path.join(root, 'node_modules', '.package-lock.json');
  const base = [VERSION, process.version, process.platform, process.arch, RUNNER_ARGS, contents(['package-lock.json', 'npm-shrinkwrap.json', 'package.json']),
    fs.existsSync(installed) ? digest(fs.readFileSync(installed)) : null];
  const tree = digest([base, project.state, contents(files.keys()), environment(env, new Set([...texts.keys()].flatMap(words)))]);
  let known;
  function load() {
    try {
      const catalog = buildCatalog(root);
      return { catalog, names: projectNames(files), shared: [...files.keys()].filter(file => globalChange(file, catalog.manifest)) };
    } catch (error) { return { error: error.message }; }
  }
  function classify(test) {
    known ??= load();
    const { catalog, error, names, shared } = known;
    if (error) return { reason: `dependencies unknown: ${error}` };
    if (catalog.real.has(test)) return { always: true, reason: 'uses the installed CLI' };
    const wrong = catalog.errors.find(message => !message.startsWith('Test has no module') || message.endsWith(` ${test}`));
    if (wrong) return { reason: `dependencies unknown: ${wrong}` };
    if (catalog.globalTests.has(test)) return { reason: 'the dependency map calls it global' };
    const found = inputsOf(test, catalog, project, names);
    if (found.reason) return found;
    const declared = [...catalog.manifest.tests[test] ?? [], ...catalog.boundaries.filter(({ text }) => text.includes(`\`${test}\``)).map(({ id }) => id)];
    const owned = declared.length ? catalog.files.filter(file => catalog.owners(file).some(id => declared.includes(id))) : [];
    return { files: new Set([...found.files, ...owned, ...shared]) };
  }
  const keys = new Map();
  function keyOf(test) {
    if (!keys.has(test)) {
      const found = classify(test);
      if (found.files) found.key = digest([base, contents(found.files), environment(env, new Set([...found.files].flatMap(words)))]);
      else if (!found.always) found.key = tree;
      keys.set(test, found);
    }
    return keys.get(test);
  }
  return { tree, keyOf };
}

// ---- The memory

export function loadMemory(root) {
  try {
    const memory = JSON.parse(fs.readFileSync(memoryFile(root), 'utf8'));
    const valid = memory.version === VERSION && Object.values(memory.tests).every(({ key, tree }) => typeof key === 'string' && typeof tree === 'string');
    return valid ? memory.tests : {};
  } catch { return {}; }
}

export function saveMemory(root, tests) {
  const file = memoryFile(root), temporary = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temporary, JSON.stringify({ version: VERSION, tests }));
  for (let attempt = 0; ; attempt++) {
    try { return fs.renameSync(temporary, file); } catch (error) {
      if (attempt === 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) { fs.rmSync(temporary, { force: true }); throw error; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // a scanner or another run holds the file
    }
  }
}

// Why each file runs or is remembered. An unchanged project needs no dependency list, which takes ten seconds to build.
export function decide(test, record, keys) {
  if (!record) return { run: true, why: 'no remembered pass' };
  const kept = record.files ? `its ${record.files} files are unchanged` : 'the project is unchanged';
  if (record.tree === keys.tree) return { run: false, why: kept };
  const { key, files, always, reason } = keys.keyOf(test);
  if (!always && record.key === key) return { run: false, why: kept };
  return { run: true, why: files ? `one of its ${files.size} files, the packages, Node or the environment changed` : `${always ? 'always runs' : 'the project changed'}: ${reason}` };
}

// ---- The result of each file, as a node:test reporter: one JSON line per file that ended, true when every test in it passed

export default async function* results(events) {
  const unproven = new Set(), passed = new Set();
  for await (const { type, data } of events) {
    if (!data?.file) continue;
    if (type === 'test:fail' || type === 'test:pass' && (data.skip !== undefined || data.todo !== undefined)) unproven.add(data.file);
    const { counts } = data;
    if (type === 'test:summary' && data.success && counts.passed && !counts.failed && !counts.cancelled && !counts.skipped && !counts.todo) passed.add(data.file);
  }
  // Only at the end: a file that exits with an error reports its failure after its summary.
  for (const file of passed) if (!unproven.has(file)) yield `${JSON.stringify(file)}\n`;
}
