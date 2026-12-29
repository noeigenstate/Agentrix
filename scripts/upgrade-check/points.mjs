// What upgrade-check.mjs decides: when it may run, what it downloads, and whether each point holds. No I/O here.
import { parseArgs } from 'node:util';
import yaml from 'js-yaml';
import names from '../../electron/shared/app-name.cjs';

const { APP_NAME } = names;
const OLD_NAME = 'Agentrix';
export const REPOSITORY = { owner: 'noeigenstate', repo: 'Agentrix' };
const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`;

export function refusal(env, platform) {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted') {
    return 'This check installs over the current user\'s Agentrix. It runs only on a GitHub-hosted runner.';
  }
  return platform === 'win32' ? null : 'This check needs Windows.';
}

export function readArguments(argv) {
  const { installer, from } = parseArgs({ args: argv, options: { installer: { type: 'string' }, from: { type: 'string' } } }).values;
  const version = new RegExp(String.raw`(?:^|[\\/])Agentrix-Setup-(${VERSION})-x64\.exe$`).exec(installer ?? '')?.[1];
  if (!version) throw new Error('--installer must be the path of an Agentrix-Setup-<version>-x64.exe.');
  const oldVersion = new RegExp(`^v(${VERSION})$`).exec(from ?? '')?.[1];
  if (!oldVersion) throw new Error('--from must be a release tag such as v1.2.3.');
  return { installer, version, tag: from, oldInstaller: `Agentrix-Setup-${oldVersion}-x64.exe` };
}

export const releaseFile = (tag, name) => `https://github.com/${REPOSITORY.owner}/${REPOSITORY.repo}/releases/download/${tag}/${name}`;

export function listedDigest(sums, name) {
  for (const line of sums.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const [, digest, file] = /^([0-9a-f]{64}) [ *](.+)$/i.exec(line) ?? [];
    if (file === name) return digest.toLowerCase();
  }
  throw new Error(`SHA256SUMS.txt does not list ${name}.`);
}

const plainPath = value => String(value ?? '').trim().replace(/^"|"$/g, '').replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
const samePath = (a, b) => plainPath(a) === plainPath(b);

export const ownEntries = entries => entries.filter(({ name, command }) =>
  /^(?:Agentrix|Kapelo)\b/i.test(name) || /\\Uninstall (?:Agentrix|Kapelo)\.exe"/i.test(command ?? ''));
export const installFolder = entry => /^"(.+)\\[^\\"]+\.exe"/.exec(entry?.command ?? '')?.[1] ?? null;

// Electron's own children carry --type=. The app also runs scripts with its executable; an agent may be what started one.
export const appRoots = processes => processes.filter(item => /\\agentrix\.exe$/i.test(item.path)
  && !/\s--type=|\.[cm]?js\b|\s-e\s/.test(item.command ?? '') && !processes.some(other => other.pid === item.parent));

// Why this computer is not a fresh one, as the check would then change somebody's installation.
export function alreadyThere({ entries, links }, profileExists) {
  return [...ownEntries(entries).map(entry => `installed: ${entry.name}`), ...links.map(link => `shortcut: ${link.name}`),
    ...(profileExists ? ['a profile folder'] : [])];
}

const show = value => JSON.stringify(value);
const showLinks = links => links.map(link => `${link.name} -> ${link.target}`).join(', ') || 'no link';

function onlyNewLink(place) {
  return ({ links }, { folder }) => {
    const found = links.filter(link => link.place === place);
    return [found.length === 1 && found[0].name === `${APP_NAME}.lnk` && samePath(found[0].target, `${folder}\\Agentrix.exe`), showLinks(found)];
  };
}

// Each check gives [holds, evidence].
const FULL = {
  [`One uninstall entry, same folder, shown as ${APP_NAME} with the new version`]: ({ entries }, { folder, version }) => {
    const own = ownEntries(entries), [entry] = own;
    return [own.length === 1 && [APP_NAME, `${APP_NAME} ${version}`].includes(entry.name) && entry.version === version
      && samePath(installFolder(entry), folder), show(own.map(({ name, version: shown, command }) => ({ name, version: shown, command })))];
  },
  'Agentrix.exe is there and runs once after the relaunch': ({ executable, processes }) => {
    const roots = appRoots(processes);
    return [executable && roots.length === 1 && roots[0].window, `file ${executable ? 'present' : 'missing'}; running: ${show(roots)}`];
  },
  [`Start menu has ${APP_NAME}.lnk and no ${OLD_NAME}.lnk`]: onlyNewLink('start menu'),
  [`Desktop has ${APP_NAME}.lnk and no ${OLD_NAME}.lnk`]: onlyNewLink('desktop'),
  'The made-up project and settings are still there': ({ workspace }, { project, settings }) => {
    const kept = workspace?.projects?.find(item => item.id === project.id);
    const shown = Object.fromEntries(Object.keys(settings).map(key => [key, workspace?.settings?.[key]]));
    return [!!kept && kept.name === project.name && samePath(kept.path, project.path)
      && Object.entries(settings).every(([key, value]) => shown[key] === value), `project ${show(kept?.name ?? null)}; settings ${show(shown)}`];
  },
  'The new version reads what the old one encrypted': ({ opened }, { version, secret }) =>
    [opened?.version === version && opened.value === secret,
      `app ${opened?.version}; ${opened?.error ?? (opened?.value === secret ? 'the same value' : 'another value')}`],
  'The agentrix command folder is on the user PATH once': ({ userPath, command }, { folder }) => {
    const count = String(userPath ?? '').split(';').filter(item => samePath(item, `${folder}\\resources\\integration\\bin`)).length;
    return [command && count === 1, `on the PATH ${count} times; agentrix.cmd ${command ? 'present' : 'missing'}`];
  },
  'app-update.yml points to the same repository': ({ feed }) => {
    const { provider, owner, repo } = yaml.load(feed) ?? {};
    return [provider === 'github' && owner === REPOSITORY.owner && repo === REPOSITORY.repo, `${provider}: ${owner}/${repo}`];
  },
};

export const ROUNDS = {
  upgrade: { title: 'after the upgrade', checks: FULL },
  again: { title: 'after a second silent install', checks: FULL },
  noDesktop: { title: 'after an upgrade with the desktop link deleted', checks: {
    'The deleted desktop link does not come back': ({ links }) => {
      const found = links.filter(link => link.place === 'desktop');
      return [found.length === 0, showLinks(found)];
    },
  } },
};

export function judge({ title, checks }, facts, expected) {
  return Object.entries(checks).map(([name, holds]) => {
    let passed, evidence;
    try { [passed, evidence] = holds(facts, expected); }
    catch (error) { [passed, evidence] = [false, error.message]; }
    return { title, name, passed: passed === true, evidence };
  });
}

// Every point of every round: one that was never judged is not proven.
export function verdict(results, failure = null) {
  const points = Object.values(ROUNDS).flatMap(({ title, checks }) => Object.keys(checks).map(name =>
    results.find(item => item.title === title && item.name === name)
      ?? { title, name, passed: false, evidence: `not reached: ${failure ?? 'the check ended early'}` }));
  return { points, proven: !failure && points.every(point => point.passed) };
}
