// Proves on a fresh GitHub Windows runner that a published version upgrades to a new installer without losing anything:
//   node scripts/upgrade-check.mjs --installer <path> --from <tag> [--all-users]
// With --all-users the old version is installed for all users, and the rest runs without administrator rights.
// It installs, starts and removes the app for the current user, so it refuses to run anywhere else.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { askElevation, buildHelper, readMachine, rightsOf, runRestricted, stopElevation, terminalCommand } from './upgrade-check/all-users.mjs';
import { ALL_USERS_ROUNDS, ROUNDS, alreadyThere, appRoots, installFolder, judge, listedDigest, ownEntries, readArguments, refusal, releaseFile,
  sharedFolder, userFolder, verdict } from './upgrade-check/points.mjs';
import { closeApp, endLeftovers, install, openFolder, readProcesses, readSystem, relaunched, withApp } from './upgrade-check/windows.mjs';
import { waitFor } from './wait.mjs';

const UPDATER = ['--updated', '/S', '--force-run']; // As electron-updater's NsisUpdater starts it.
const SETTINGS = { fontSize: 17, closeToTray: false, restoreSessions: false };
const profile = path.join(process.env.APPDATA ?? '', 'Agentrix');
const readWorkspace = () => JSON.parse(fs.readFileSync(path.join(profile, 'workspace.json'), 'utf8'));
const step = text => console.log(`[${new Date().toISOString().slice(11, 19)}] ${text}`);

async function download(tag, name) {
  const response = await fetch(releaseFile(tag, name), { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Download of ${name} from ${tag} failed: HTTP ${response.status}.`);
  return Buffer.from(await response.arrayBuffer());
}

async function fetchOldInstaller({ tag, oldInstaller }, directory) {
  const [sums, bytes] = await Promise.all([download(tag, 'SHA256SUMS.txt'), download(tag, oldInstaller)]);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== listedDigest(sums.toString('utf8'), oldInstaller)) throw new Error(`${oldInstaller} does not match the release's SHA256SUMS.txt.`);
  step(`${oldInstaller} matches SHA256SUMS.txt: ${digest}`);
  const file = path.join(directory, oldInstaller);
  fs.writeFileSync(file, bytes);
  return file;
}

// Installs the old version and gives its folder. Both its links must be there, or a later missing one would prove nothing.
async function installOld(file) {
  await install(file, ['/S', '/currentuser']);
  const { entries, links } = await readSystem(), own = ownEntries(entries);
  const seen = links.map(link => `${link.place}: ${link.name}`).sort();
  if (own.length !== 1 || !installFolder(own[0]) || seen.join() !== 'desktop: Agentrix.lnk,start menu: Agentrix.lnk') {
    throw new Error(`The old version did not install as expected: ${JSON.stringify({ own, seen })}`);
  }
  step(`Installed ${own[0].name} in ${installFolder(own[0])}`);
  return { folder: installFolder(own[0]), desktop: links.filter(link => link.place === 'desktop') };
}

// The old version itself saves the project and settings and encrypts the value.
async function seed(folder, directory) {
  const projectFolder = path.join(directory, 'made-up-project'), secret = `made-up-${randomUUID()}`;
  fs.mkdirSync(projectFolder);
  const encrypted = await withApp(folder, async (app, page) => {
    await openFolder(folder, projectFolder);
    await page.evaluate(settings => window.agentrix.settings(settings), SETTINGS);
    await waitFor(() => {
      const { projects, settings } = readWorkspace();
      return projects.length === 1 && Object.entries(SETTINGS).every(([key, value]) => settings[key] === value);
    }, 'the old version saves the made-up project and settings');
    return app.evaluate(({ safeStorage }, value) => safeStorage.encryptString(value).toString('base64'), secret);
  });
  const [{ id, name, path: location }] = readWorkspace().projects;
  step(`Seeded project ${name} and settings ${JSON.stringify(SETTINGS)}`);
  return { project: { id, name, path: location }, settings: SETTINGS, secret, encrypted };
}

// Read in the new version itself: what it says it is and what it makes of the old one's encrypted value.
const decrypt = (folder, encrypted) => withApp(folder, app => app.evaluate(({ app: electronApp, safeStorage }, value) => {
  const version = electronApp.getVersion();
  try { return { version, value: safeStorage.decryptString(Buffer.from(value, 'base64')) }; }
  catch (error) { return { version, error: error.message }; }
}, encrypted));

// `more` looks at what else counts while the relaunched app is still open.
async function observe(folder, encrypted, more = () => ({})) {
  const processes = await relaunched(folder), system = await readSystem(), added = await more(processes, system);
  await closeApp(folder, processes);
  const opened = await decrypt(folder, encrypted), resources = path.join(folder, 'resources');
  return { ...system, processes, opened, workspace: readWorkspace(), feed: fs.readFileSync(path.join(resources, 'app-update.yml'), 'utf8'),
    executable: fs.existsSync(path.join(folder, 'Agentrix.exe')), command: fs.existsSync(path.join(resources, 'integration/bin/agentrix.cmd')), ...added };
}

async function requireFresh() {
  const found = alreadyThere(await readSystem(), fs.existsSync(profile));
  if (found.length) throw new Error(`This computer is not fresh, nothing was changed: ${found.join(', ')}`);
}

async function run(options, results) {
  await requireFresh();
  const directory = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'upgrade-check-'));
  const oldInstaller = await fetchOldInstaller(options, directory);
  let folder;
  try {
    ({ folder } = await installOld(oldInstaller));
    const { encrypted, ...seeded } = await seed(folder, directory), expected = { folder, version: options.version, ...seeded };
    for (const round of [ROUNDS.upgrade, ROUNDS.again]) {
      step(`Installing ${options.version} the way the updater does`);
      await install(options.installer, UPDATER);
      results.push(...judge(round, await observe(folder, encrypted), expected));
    }
    step('Going back to the old version, to upgrade once without its desktop link');
    const { desktop } = await installOld(oldInstaller);
    for (const link of desktop) fs.rmSync(link.file);
    await install(options.installer, UPDATER);
    // The app repairs its links before it opens its window.
    await relaunched(folder);
    results.push(...judge(ROUNDS.noDesktop, await readSystem(), expected));
  } finally {
    if (folder) await endLeftovers(folder);
  }
}

// The user's own temporary folder: what the administrator puts there can be read without administrator rights.
const userDirectory = () => fs.mkdtempSync(path.join(process.env.LOCALAPPDATA, 'Temp', 'upgrade-check-'));

// With administrator rights: installs the old version for all users, then hands over to this script without them.
async function handOver(options) {
  await requireFresh();
  const directory = userDirectory();
  await install(await fetchOldInstaller(options, directory), ['/S', '/allusers']);
  const { entries } = await readSystem(), folder = sharedFolder(entries, process.env.ProgramFiles);
  if (!folder) throw new Error(`The old version did not install for all users: ${JSON.stringify(ownEntries(entries))}`);
  step(`Installed ${options.oldInstaller} for all users in ${folder}`);
  const helper = await buildHelper(directory), refused = await askElevation(helper);
  // Granted here, so that the later refusal is about the rights and not about the request.
  if (refused) throw new Error(`A request for administrator rights fails even with them: Windows error ${refused}.`);
  await stopElevation();
  step('Going on without administrator rights');
  return runRestricted(helper, [process.execPath, fileURLToPath(import.meta.url), '--installer', options.installer, '--from', options.tag,
    '--all-users', '--helper', helper]);
}

async function runAllUsers({ installer, version, helper }, results) {
  results.push(...judge(ALL_USERS_ROUNDS.restricted, { rights: await rightsOf(helper, process.pid), refused: await askElevation(helper) }));
  if (results.some(point => !point.passed)) throw new Error('This process can still get administrator rights, so the update would prove nothing.');
  const old = sharedFolder((await readSystem()).entries, process.env.ProgramFiles), programs = path.join(process.env.LOCALAPPDATA, 'Programs');
  let folder;
  try {
    const { encrypted, ...seeded } = await seed(old, userDirectory()), before = await readMachine(old, (await readSystem()).links);
    const look = async (processes, { links }) => ({ processes: [...processes, ...await readProcesses(old)], machine: await readMachine(old, links),
      appRights: await Promise.all(appRoots(processes).map(({ pid }) => rightsOf(helper, pid))), terminal: await terminalCommand() });
    for (const round of [ALL_USERS_ROUNDS.moved, ALL_USERS_ROUNDS.again]) {
      step(`Installing ${version} the way the updater does`);
      await install(installer, UPDATER);
      folder ??= userFolder((await readSystem()).entries);
      if (!folder) throw new Error('The installer ended without an installation for this user.');
      results.push(...judge(round, await observe(folder, encrypted, look), { folder, programs, version, before, ...seeded }));
    }
  } finally {
    for (const place of [old, folder]) if (place) await endLeftovers(place);
  }
}

async function main() {
  const refused = refusal(process.env, process.platform);
  if (refused) throw new Error(refused);
  const options = readArguments(process.argv.slice(2)), results = [];
  options.installer = path.resolve(options.installer);
  if (!fs.existsSync(options.installer)) throw new Error(`No installer at ${options.installer}.`);
  if (options.allUsers && !options.helper) { process.exitCode = await handOver(options); return; }
  const [check, rounds] = options.allUsers ? [runAllUsers, ALL_USERS_ROUNDS] : [run, ROUNDS];
  const failure = await check(options, results).then(() => null, error => error.message);
  const { points, proven } = verdict(results, failure, rounds);
  for (const { title, name, passed, evidence } of points) console.log(`${passed ? 'PASSED' : 'FAILED'} ${title}: ${name} | ${evidence}`);
  if (failure) console.error(`The check stopped: ${failure}`);
  process.exitCode = proven ? 0 : 1;
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
