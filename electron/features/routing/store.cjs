const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { guideMetadata } = require('./guide-format.cjs');
const modelSeats = require('./model-seats.cjs');
const { adapters, adapterOf, agentIds, localModel } = require('../cli-adapters/registry.mjs');
const { legacyRestoreAgent } = require('../cli-adapters/registry.cjs');
const { adapterOfModel, agentOfModel, allowsUltracode, validModel, EFFORT } = require('./seat-rules.mjs');
const { buildSeatSnapshot, cleanConfig, compactConfig, dispatchChoice, emptyConfig, expandV1Team,
  hasConfiguredV1Team, maxSeatSnapshotBytes, resolveTeam, validateTeam, movedToLibrary, withHistoricalRoles } = require('./team-roles.cjs');
const { roleIds } = require('./role-defaults.cjs');
const { ROLE_CARD_MAX_BYTES } = require('./role-definition.mjs');
const { MAX_BYTES: ROUTING_MAX_BYTES, canonicalJSON, readRouting, writeRouting, serializeRouting,
  routingState, reviewFile, routingWatch, canonicalPath, lookupPathTrust, recordPathTrust } = require('./project-routing.cjs');
const { SEAT_BYTES } = require('../agents/call-seat.cjs');
const { renderRoutingGuide, modelWords } = require('./guide-render.cjs');
const { roleDefinitionText, roleCardKey, roleCardMarker } = require('../agents/role-definition.cjs');
const { ModelCatalog, modelRow, trackModelRuntime } = require('./model-catalog.cjs');
const { probeCodex, probeClaude } = require('./model-probe.cjs');
const { writeFileAtomic: writeFile } = require('../../atomic-write.cjs');
const { MAX_BYTES } = require('../../shared/front-matter.cjs');
const { launchNote, modeNote, roleTable, routingChangeNote } = require('./mode-notes.cjs');
const { pruneGuides } = require('./guide-cleanup.cjs');
const { RESEARCH_LEAD, positionRoles, positionSeats } = require('./position-seats.cjs');
const { planDiscussion, settingOf } = require('./discussion.cjs');
const { SEAT_OF, positionOf: positionAt } = require('../../shared/positions.mjs');

// The program each pane's saved conversation is of: [pane, CLI].
const savedPrograms = project => [project, ...project?.terminals ?? []].filter(pane => pane?.restore?.threadId)
  .map(pane => [pane.id, pane.restore.agent || legacyRestoreAgent]);

// The saved conversations that go on with their own program, by pane: all but those of a pane whose lead the owner chose on another one since. A
// default lead is nobody's choice, so it takes no conversation over. A name that is no model chooses no program.
function savedLeads(project, { roles }, lead) {
  const own = savedPrograms(project).filter(([id, agent]) => {
    const choice = positionAt(project, id) === 'researcher' && roles[RESEARCH_LEAD]?.model || roles[lead]?.model;
    return !choice || !validModel(choice) || agentOfModel(choice) === agent;
  });
  return own.length ? Object.fromEntries(own) : null;
}

// Closing a store's watchers does not end its running conversations.
const liveSessionSnapshots = new Map();
// Launch snapshots a store keeps between publishes, oldest dropped first.
const MAX_LAUNCHES = 32;
const digest = value => createHash('sha256').update(value).digest('hex');
const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const configDigest = config => digest('agentrix-routing-config-v2\n' + canonicalJSON(config).json);
const trustDigest = (fileDigest, config) => digest('agentrix-routing-trust-v2\n' + fileDigest + '\n' + canonicalJSON(config).json);
const readV2Markers = stored => {
  const v2 = isRecord(stored?.v2) ? stored.v2 : {};
  return {
    ...(typeof v2.template === 'string' && { template: v2.template }),
    local: isRecord(v2.local) ? { ...v2.local } : {},
    trust: isRecord(v2.trust) ? { ...v2.trust } : {},
  };
};
const packV2Markers = ({ template, local, trust }) => {
  const next = {
    ...(template && { template }),
    ...(Object.keys(local).length && { local }),
    ...(Object.keys(trust).length && { trust }),
  };
  return Object.keys(next).length ? next : undefined;
};
const isTrustV2 = (stored, id, trust) => Boolean(
  id && typeof trust?.digest === 'string' && isRecord(trust?.config)
  && typeof stored?.v2?.trust?.[id] === 'string'
  && stored.v2.trust[id] === trustDigest(trust.digest, trust.config),
);
// The lead's changes that a project's settings hold ({ id, seat }), oldest first. They are part of the trust record, so the one write that puts
// settings in force says whose they are. A save or an acceptance that is not the lead's marks those whose role, or whose setting of
// discussions, it edits (`edited`), for good.
const MAX_LEAD_CHANGES = 200;
function leadChanges(prior, config, by) {
  const changes = Array.isArray(prior?.changes) ? prior.changes.filter(isRecord) : [];
  if (by) return [...changes, by].slice(-MAX_LEAD_CHANGES);
  return changes.map(change => change.edited || isDeepStrictEqual(settingOf(prior.config, change.seat), settingOf(config, change.seat))
    ? change : { ...change, edited: true });
}
const MAX_SSH_GUIDE_BYTES = 4 * 1024 * 1024;
const MAX_SSH_GUIDE_JSON_BYTES = 5 * 1024 * 1024;
// Worst-case weights for .slice(0, 8192): 3 UTF-8 bytes/code-unit raw, 6 JSON bytes/code-unit if control-escaped (\u00xx).
const WORST_WEIGHTS_UTF8 = '汉'.repeat(8192);
const WEIGHTS_JSON_ESCAPE_DELTA = 8192 * 6 - Buffer.byteLength(WORST_WEIGHTS_UTF8);
const worstSessionLead = () => ({
  cli: adapters().reduce((best, { manifest }) => manifest.label.length > best.length ? manifest.label : best, 'Claude Code'),
  model: 'm'.repeat(160), effort: 'e'.repeat(32), fast: 'ultrafast', ultracode: true,
});
const kbText = bytes => `${Math.ceil(bytes / 1024)} KB`;
const mbText = bytes => `${(Math.ceil((bytes / (1024 * 1024)) * 10) / 10).toFixed(1)} MB`;
// Whether a conductor's role tools read the owner's message of its turn (mode-notes.cjs passThrough). The notes made here go
// only to native sessions (native-session host, session-presentation), and a local native lead's router records its turn;
// an SSH lead has no record. A terminal lead takes none of these notes.
const ownerWords = remote => !remote;
const sshCatalogAgents = adapters().filter(({ manifest }) => modelSeats.hasRemoteCatalog(manifest)).map(({ manifest }) => manifest.id);
// CLIs whose models an SSH project offers when the server's own CLI passes its check (Claude Code: this computer's list of models).
const sshCheckedAgents = adapters().filter(({ manifest }) => manifest.models.sshCheck).map(({ manifest }) => manifest.id);
// The codes that say a server's CLI is missing or too old, and those of one that is there and asks for a sign-in.
const CLI_ABSENT = /_cli_(?:required|outdated)$|^unsupported_\w+_version$/, SIGNED_OUT = /_auth_required$/;
// A failed look at a server's CLI. Any other failure, a lost link above all, says nothing of the CLI: what was `known` holds.
function remoteFailure(error, known) {
  const code = String(error?.code ?? ''), signedOut = error?.category === 'auth' || SIGNED_OUT.test(code);
  return { ok: false, reason: String(error?.message || error).slice(0, 300), absent: CLI_ABSENT.test(code) || !signedOut && known?.absent === true };
}

const canonical = file => {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.replace(/\\/g, '/').toLowerCase() : resolved;
};

// A saved seat or an SSH team receipt cannot confirm a model change. Keep launch details only for that same model.
function currentLead(confirmed, launch) {
  if (!confirmed) return launch;
  const model = confirmed.model ?? launch?.model;
  if (!validModel(model) || confirmed.agent && agentOfModel(model) !== confirmed.agent) return launch;
  const prior = launch?.model === model ? launch : {};
  return { ...prior, model, effort: confirmed.effort ?? prior.effort ?? '', ...(confirmed.fast != null && { fast: confirmed.fast }) };
}

// Only these fields of a native session belong in the guide or its cache key. Its CLI may have no catalog yet.
function guideLead(agent, spec) {
  if (!spec) return null;
  const cli = adapterOf(spec.agent ?? agent)?.manifest;
  if (!cli) return null;
  const model = validModel(spec.model) && agentOfModel(spec.model) === cli.id ? spec.model : null;
  return { cli: cli.label, model: model ?? 'CLI default',
    effort: typeof spec.effort === 'string' && EFFORT.test(spec.effort) ? spec.effort : null,
    fast: spec.fast === 'ultrafast' ? spec.fast : spec.fast === true,
    ultracode: spec.ultracode === true && cli.models.ultracodeLead };
}

// The CLIs a project's settings lead with: the lead's, and the Researcher's beside it.
const leadClis = seats => seats?.leadAgent && [seats.leadAgent, seats.positions && positionSeats(seats, 'researcher').leadAgent].filter(Boolean).join(' ');

const routingFailure = (code, error = {}) => ({
  ok: false, code, message: error.message ?? code,
  ...(error.role && { role: error.role }), ...(error.seat && { seat: error.seat }), ...(error.field && { field: error.field }),
  ...(error.bytes !== undefined && { bytes: error.bytes }), ...(error.limit !== undefined && { limit: error.limit }),
});

function loadOptions(file, report) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError('Invalid routing JSON structure.');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return migrateOptions(file, report);
    const corrupt = error instanceof SyntaxError;
    if (corrupt) {
      try { fs.copyFileSync(file, `${file}.corrupt-${randomUUID()}.bak`); }
      catch (backupError) { report(backupError); }
    }
    report(new Error(`Skipping routing JSON ${file}: ${error.message}`));
    return corrupt ? {} : null;
  }
}

function stripOperationConfig(config) {
  if (!config || !Object.hasOwn(config, 'operations')) return;
  delete config.operations;
}

function stripLegacyOperations(saved) {
  if (!saved) return;
  stripOperationConfig(saved.template);
  for (const config of Object.values(saved.local || {})) stripOperationConfig(config);
  for (const record of Object.values(saved.trust || {})) stripOperationConfig(record?.config);
}

function migrateOptions(file, report) {
  try {
    const old = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'skills.json'), 'utf8'))?.['builtin:model-routing'];
    if (!old || typeof old !== 'object' || Array.isArray(old)) return {};
    const options = {};
    for (const key of ['routing', 'seatDefaultModels', 'team']) {
      if (Object.hasOwn(old, key)) options[key] = old[key];
    }
    stripLegacyOperations(options.routing);
    return options;
  } catch (error) {
    if (error.code !== 'ENOENT') report(error);
    return error.code === 'ENOENT' || error instanceof SyntaxError ? {} : null;
  }
}

const FALLBACK_ROUTING_POLL_MS = 2_000;
const WATCHED_ROUTING_POLL_MS = 30_000;
const ROUTING_WATCH_DEBOUNCE_MS = 25;
const RENDERED_TOUCH_MS = 24 * 60 * 60 * 1000;
const SEATS_CACHE_LIMIT = 64;
// What the template is edited against (SeatsInfo.thisComputer).
const THIS_COMPUTER = ['roles', 'shippedOrder', 'defaults', 'template', 'effective', 'issues', 'catalog', 'installed', 'cliStates',
  'catalogAt', 'catalogErrors', 'catalogPending'];
const SEATS_RACY_NS = 2_000_000_000n;

function isRelevantWatchName(filename, watchingRoot, root) {
  if (!filename) return true;
  const raw = String(filename);
  if (path.isAbsolute(raw)) return true;
  // A watcher may name a file by its path below the watched folder.
  const names = (process.platform === 'win32' ? raw.toLowerCase() : raw).split(/[\\/]+/).filter(Boolean);
  const base = process.platform === 'win32' ? path.basename(root).toLowerCase() : path.basename(root);
  return names.includes('.agentrix') || names.at(-1) === 'routing.json' || watchingRoot && names.length === 1 && names[0] === base;
}

// One timer for all its roots, however many projects are open. A poll only stats .agentrix and routing.json.
function createRoutingPoller(ms) {
  const callbacks = new Set();
  let timer = null;
  const sync = () => {
    if (!callbacks.size) { clearTimeout(timer); timer = null; return; }
    if (timer) return;
    timer = setTimeout(() => { timer = null; for (const fn of [...callbacks]) fn(); sync(); }, ms);
    timer.unref?.();
  };
  return {
    add(fn) { callbacks.add(fn); sync(); },
    delete(fn) { callbacks.delete(fn); sync(); },
    clear() { callbacks.clear(); sync(); },
  };
}

// `pollers.fallback` reads a root fs.watch could not attach to; `pollers.watched` finds the change whose event was lost.
function watchRoutingRoot(root, onChange, initial, pollers) {
  let stopped = false, soonTimer = null, pending = null, queued = null;
  let fsWatcher = null, watchedFolder = null, last = initial ? JSON.stringify(initial) : '';
  const closeWatcher = () => { fsWatcher?.close(); fsWatcher = null; watchedFolder = null; };
  const pollBy = kind => {
    for (const [name, poller] of Object.entries(pollers)) if (name === kind) poller.add(poll); else poller.delete(poll);
  };
  // True when it attached a new watcher.
  const follow = folder => {
    if (stopped || !folder) { closeWatcher(); if (!stopped) pollBy('fallback'); return false; }
    if (folder === watchedFolder && fsWatcher) { pollBy('watched'); return false; }
    closeWatcher();
    let target = folder;
    try { target = fs.realpathSync.native(folder); } catch {}
    const watchingRoot = canonical(folder) === canonical(root);
    try {
      const handle = fs.watch(target, { persistent: false, recursive: false }, (_type, filename) => {
        if (stopped || soonTimer || !isRelevantWatchName(filename, watchingRoot, root)) return;
        soonTimer = setTimeout(() => { soonTimer = null; void poll(); }, ROUTING_WATCH_DEBOUNCE_MS);
        soonTimer.unref?.();
      });
      handle.on?.('error', () => {
        if (fsWatcher !== handle) return;
        closeWatcher();
        if (!stopped && !pending) pollBy('fallback');
      });
      fsWatcher = handle;
      watchedFolder = folder;
      pollBy('watched');
      return true;
    } catch { closeWatcher(); pollBy('fallback'); return false; }
  };
  const look = async () => {
    if (stopped) return null;
    const state = routingWatch(root), snapshot = JSON.stringify(state);
    if (snapshot !== last) { last = snapshot; onChange(state); }
    return state;
  };
  const poll = () => {
    if (stopped) return Promise.resolve(null);
    if (pending) return queued ||= pending.then(() => { queued = null; return poll(); });
    // What changed between a look and its new watcher sent no event: look again.
    const settle = state => !stopped && follow(state?.folder) ? look().then(settle) : state;
    pending = Promise.resolve().then(look).then(settle).catch(() => { follow(null); return null; }).finally(() => { pending = null; });
    return pending;
  };
  if (!initial || follow(initial.folder)) void poll();
  return { poll, stop() { stopped = true; pollBy(null); clearTimeout(soonTimer); closeWatcher(); } };
}

class RoutingStore {
  constructor({ dataDir, guideFile, getProjects = () => [], loaded = () => true, getAgents = () => ({}), routingNote = () => '', changed = () => {}, report = () => {},
    getModels = () => [], modelProbes = {}, readRemoteModels, checkRemote, now = Date.now, seatSession = () => null, getUsedSeats = () => [], getUsedSeatsAsync = null,
    freshProbes = modelProbes, roleStarting = () => false, positionOf = () => null,
    translate = (text, values) => text.replace(/\{(\w+)\}/g, (_all, key) => values[key]) }) {
    Object.assign(this, { dataDir, getProjects, loaded, getAgents, routingNote, changed, report, getModels, seatSession, getUsedSeats, getUsedSeatsAsync, now, roleStarting, positionOf, translate });
    this.renderedDir = path.join(dataDir, 'routing', 'rendered');
    this.optionsFile = path.join(dataDir, 'routing-settings.json');
    const options = loadOptions(this.optionsFile, report);
    this.options = options ?? {};
    this.optionsReadable = options !== null;
    this.routingWatchers = new Map();
    this.routingPollers = { fallback: createRoutingPoller(FALLBACK_ROUTING_POLL_MS), watched: createRoutingPoller(WATCHED_ROUTING_POLL_MS) };
    this.routingSeen = new Set();
    this.routingReviews = new Map();
    this.routingSeedTried = new Set();
    this.launches = new Map();
    this.renderedSnapshots = new Map();
    this.seatsCache = new Map();
    // The CLIs whose first look in this run of the app has not ended.
    this.looks = new Set();
    this.localLeads = new Map();
    this.remoteCatalogs = new WeakMap();
    this.readRemoteModels = readRemoteModels;
    // Per SSH project, each checked CLI's last answer from its server: { ok } or { ok: false, reason, absent }.
    this.checkRemote = checkRemote; this.remoteChecks = new WeakMap();
    this.projectPaths = new Map();
    // The CLIs whose version changed since their list was last read, and each version whose list was asked for in this run.
    this.staleLists = new Map(); this.askedLists = new Set();
    // Each read of a list that a program started for it answers, and the version that was installed then.
    this.freshReads = new WeakMap();
    this.modelCatalog = new ModelCatalog({ dataDir, probes: this.versionedProbes(modelProbes, freshProbes), now, report, changed: () => this.publish(null) });
    try {
      if (fs.statSync(guideFile).size > MAX_BYTES) throw new Error('Routing guide is too large.');
      const text = fs.readFileSync(guideFile, 'utf8');
      this.entry = { ...guideMetadata(text, path.basename(guideFile, '.md')), path: guideFile, text };
    } catch (error) { report(error); }
    this.agentStates = this.readAgentStates();
    this.migrateTeams();
    this.migrateRoutingV2();
    this.pruneProjects();
    this.persistOptions();
    this.noteVersions();
    this.pruneRenderedGuides();
  }

  // savedProjectId: the project whose settings were saved, undefined for a save or file that speaks to all projects, and null where nobody
  // saved: a list that was read, a CLI installed or gone. A lead's change of the last kind waits for its reply (session-presentation.cjs).
  publish(savedProjectId) {
    this.launches.clear();
    this.renderedSnapshots.clear();
    this.seatsCache.clear();
    this.publishing = null;
    const projects = this.getProjects();
    const targetProjects = savedProjectId ? projects.filter(project => project.id === savedProjectId) : projects;
    const moves = new Set(), snapshots = new Map();
    const leads = savedProjectId ? new Map(this.localLeads) : new Map();
    const sharedLocal = targetProjects.some(project => project.kind !== 'ssh') ? this.routingContext(null) : null;
    for (const project of targetProjects) {
      const context = project.kind === 'ssh' ? this.routingContext(project) : sharedLocal;
      const seats = this.seatsInfoWithContext(project, false, context);
      const previous = this.localLeads.get(project.id), clis = leadClis(seats);
      snapshots.set(project.id, seats);
      if (clis) {
        leads.set(project.id, clis);
        if (previous !== clis) moves.add(project.id);
      } else {
        leads.delete(project.id);
      }
    }
    this.localLeads = leads;
    // The lead, role cards and mode note of this publication all read the same project file. Never cache across saves.
    this.publishing = snapshots;
    try { this.changed(moves, savedProjectId)?.catch?.(this.report); }
    finally { this.publishing = null; }
  }

  readAgentStates() {
    const agents = this.getAgents();
    return Object.fromEntries(agentIds().map(id => [id, modelSeats.cliStateOf(agents, id)]));
  }

  // Main tells of every word about the CLIs, install progress included. Only a CLI that was installed, updated or removed is published.
  agentsChanged() {
    if (this.closed) return;
    this.noteVersions();
    this.readNewLists();
    const states = this.readAgentStates(), changed = agentIds().filter(id => states[id] !== this.agentStates[id]);
    if (!changed.length) return;
    this.agentStates = states;
    for (const id of changed) this.modelCatalog.forgetError(id);
    // Before the publication, which then says that the list is being read.
    this.readLeadLists();
    try { this.publish(null); } catch (error) { this.report(error); }
  }

  // Main's first looks, by CLI ({ id: promise }). Until one ends, a CLI that is not found yet may still be: `looking` of seatsInfo.
  awaitFirstLooks(looks) {
    for (const [id, look] of Object.entries(looks)) {
      this.looks.add(id);
      const ended = () => {
        const missing = this.stillLooked().includes(id);
        this.looks.delete(id);
        // One that was found has been told of by its state (agentsChanged).
        if (missing && !this.closed) try { this.publish(null); } catch (error) { this.report(error); }
      };
      void Promise.resolve(look).then(ended, ended);
    }
  }

  stillLooked(agents = this.getAgents()) { return [...this.looks].filter(id => !agents[id]?.installed); }

  // The version of `id` that Agentrix itself runs, once it was seen at work.
  cliVersion(id) {
    const agents = this.getAgents();
    return modelSeats.cliStateOf(agents, id) === 'ready' ? agents[id].native?.version ?? agents[id].version ?? null : null;
  }

  // A version seen for the first time is only written down: nothing says that the list there is came from another one.
  noteVersions() {
    for (const id of agentIds()) {
      const version = this.cliVersion(id), known = this.options.listVersions?.[id];
      if (!version) continue;
      if (!known) this.saveListVersion(id, version);
      else if (known === version || this.askedLists.has(`${id} ${version}`)) this.staleLists.delete(id);
      else this.staleLists.set(id, version);
    }
  }

  saveListVersion(id, version) {
    if (this.closed) return;
    this.options = { ...this.options, listVersions: { ...this.options.listVersions, [id]: version } };
    this.persistOptions();
  }

  // Refresh, and whatever asks for a list that is not the installed version's, asks a program started for it (`freshProbes`), never an
  // open session.
  versionedProbes(probes, freshProbes) {
    return Object.fromEntries(Object.entries(probes).map(([id, probe]) => [id, async (refresh = false) => {
      const read = this.modelCatalog.pending.get(id), version = this.cliVersion(id) ?? this.staleLists.get(id);
      const started = () => { if (read) this.freshReads.set(read, this.cliVersion(id)); };
      if (!refresh && (!version || this.options.listVersions?.[id] === version)) return probe({ started });
      this.staleLists.delete(id);
      if (version) this.askedLists.add(`${id} ${version}`);
      started();
      const rows = await freshProbes[id]();
      if (version) this.saveListVersion(id, version);
      return rows;
    }]));
  }

  // The same catalog, asked for this CLI alone.
  readList(id, refresh, reason = 'manual') {
    const { probes } = this.modelCatalog;
    return Object.assign(Object.create(this.modelCatalog), { probes: { [id]: () => probes[id](refresh) } }).refresh(reason);
  }

  // A CLI whose manifest names no model (`fallback`) can lead only once its list is read. It is read as soon as no other CLI can lead, and nobody
  // waits for it: the window hears of it as of any list. A failed read is made up for at the next call, after a minute at the earliest.
  readLeadLists() {
    if (this.closed) return;
    const agents = this.getAgents(), { probes } = this.modelCatalog;
    // One nobody has looked for yet may lead without any list.
    if (agentIds().some(id => agents[id]?.installed == null)) return;
    const installed = Object.fromEntries(agentIds().map(id => [id, agents[id].installed]));
    for (const id of modelSeats.leadsToRead(installed, this.modelCatalog.rows())) {
      if (probes[id] && modelSeats.cliStateOf(agents, id) === 'ready') this.readList(id, false, 'dialog').catch(this.report);
    }
  }

  // Refresh shares an open read only when a program of the installed version answers it. Any other read ends first, so one process runs.
  async refreshList(id) {
    const { pending } = this.modelCatalog;
    for (let read = pending.get(id); read; read = pending.get(id)) {
      await read;
      if (this.closed || this.freshReads.get(read) === this.cliVersion(id)) return;
    }
    await this.readList(id, true);
  }

  refreshLists() {
    return Promise.all(Object.keys(this.modelCatalog.probes).map(id => {
      const read = this.refreshList(id);
      return adapterOf(id).manifest.models.catalogBackground ? void read.catch(this.report) : read;
    }));
  }

  // Asked with every state main tells, so a list that had to wait for a role's start or an open read is read soon after.
  readNewLists() {
    if (this.closed || !this.staleLists.size || this.roleStarting()) return;
    const { probes, pending } = this.modelCatalog;
    for (const id of this.staleLists.keys()) {
      if (!probes[id] || pending.has(id)) continue;
      this.readList(id).catch(this.report);
    }
  }

  pruneRenderedGuides(now = this.now()) {
    const live = new Set([...liveSessionSnapshots.values()].flatMap(session => [...session.files]));
    pruneGuides(this.renderedDir, live, this.report, now);
  }

  migrateTeams() {
    const entry = this.entry;
    if (!entry?.seats?.length || this.options.routing) return;
    const { team, ...rest } = this.options;
    if (!team) return;
    const ids = roleIds(entry);
    const roles = modelSeats.cleanStoredSeats(team?.global, ids);
    const template = { roles };
    // Those of removed projects go with pruneProjects, which knows whether the project list could be read.
    const local = Object.fromEntries(Object.entries(team.projects || {}).map(([id, seats]) =>
      [id, { roles: { ...roles, ...modelSeats.cleanStoredSeats(seats, ids) } }]));
    this.options = { ...rest, routing: { template, local, trust: {} } };
  }

  migrateRoutingV2() {
    const entry = this.entry, routing = this.options.routing;
    if (!entry?.seats?.length || !isRecord(routing)) return;
    const v2 = readV2Markers(routing);
    const migrateConfig = (raw, marker) => {
      if (!isRecord(raw)) return { config: raw, marker: undefined };
      const currentDigest = configDigest(raw);
      if (marker === currentDigest) return { config: raw, marker };
      let candidate;
      try { candidate = cleanConfig(raw, entry, null, { stored: true }).config; }
      catch { return { config: raw, marker: currentDigest }; }
      const migrated = hasConfiguredV1Team(candidate) ? expandV1Team(raw) : raw;
      return { config: migrated, marker: configDigest(migrated) };
    };
    let changed = Object.hasOwn(routing, 'schemaVersion');
    const { schemaVersion: _legacyVersion, ...base } = routing;
    const next = { ...base };
    if (Object.hasOwn(routing, 'template')) {
      const migrated = migrateConfig(routing.template, v2.template);
      if (migrated.config !== routing.template || migrated.marker !== v2.template) changed = true;
      next.template = migrated.config;
      v2.template = migrated.marker;
    } else if (v2.template) {
      delete v2.template;
      changed = true;
    }
    if (isRecord(routing.local)) {
      const local = {}, localMarkers = {};
      for (const [id, cfg] of Object.entries(routing.local)) {
        const migrated = migrateConfig(cfg, v2.local[id]);
        if (migrated.config !== cfg || migrated.marker !== v2.local[id]) changed = true;
        local[id] = migrated.config;
        if (migrated.marker) localMarkers[id] = migrated.marker;
      }
      if (Object.keys(v2.local).some(id => !Object.hasOwn(localMarkers, id))) changed = true;
      next.local = local;
      v2.local = localMarkers;
    } else if (Object.keys(v2.local).length) {
      v2.local = {};
      changed = true;
    }
    // Keep routing.trust untouched so downgrading to v1 preserves trust for unchanged files.
    const packed = packV2Markers(v2);
    if (packed) next.v2 = packed; else delete next.v2;
    if (changed) this.options = { ...this.options, routing: next };
  }

  rememberProjectPaths(projects = this.getProjects()) {
    for (const project of projects) {
      if (project && project.kind !== 'ssh' && project.id && project.path) this.projectPaths.set(project.id, project.path);
    }
  }

  pruneProjects() {
    const active = this.getProjects(), projects = new Set(active.map(project => project.id));
    this.rememberProjectPaths(active);
    // A project list that could not be read (`loaded`) proves no project removed.
    if (!this.loaded()) return false;
    let modified = false;
    for (const id of this.routingSeedTried) if (!projects.has(id)) this.routingSeedTried.delete(id);
    for (const id of this.routingSeen) if (!projects.has(id)) this.routingSeen.delete(id);
    for (const id of this.routingReviews.keys()) if (!projects.has(id)) this.routingReviews.delete(id);
    const routing = this.options.routing;
    const v2 = isRecord(routing?.v2) ? routing.v2 : null;
    for (const id of Object.keys(isRecord(routing?.local) ? routing.local : {})) if (!projects.has(id)) {
      delete routing.local[id];
      if (isRecord(v2?.local) && Object.hasOwn(v2.local, id)) delete v2.local[id];
      modified = true;
    }
    for (const id of Object.keys(isRecord(routing?.trust) ? routing.trust : {})) {
      if (projects.has(id)) continue;
      const record = routing.trust[id], knownPath = this.projectPaths.get(id);
      if (knownPath && typeof record?.digest === 'string' && record.digest && lookupPathTrust(routing, knownPath)?.digest !== record.digest) {
        routing.trustByPath = recordPathTrust(routing.trustByPath, knownPath, record.digest, record.at ?? this.now());
      }
      delete routing.trust[id];
      if (isRecord(v2?.trust) && Object.hasOwn(v2.trust, id)) delete v2.trust[id];
      modified = true;
    }
    if (v2 && modified) {
      const packed = packV2Markers(readV2Markers(routing));
      if (packed) routing.v2 = packed; else delete routing.v2;
    }
    for (const id of this.projectPaths.keys()) if (!projects.has(id)) this.projectPaths.delete(id);
    for (const id of this.localLeads.keys()) if (!projects.has(id)) this.localLeads.delete(id);
    this.forgetSessions(projectId => !projects.has(projectId));
    return modified;
  }

  persistOptions() {
    // A failed startup read may have left saved settings we cannot safely replace.
    if (!this.optionsReadable) return false;
    const text = JSON.stringify(this.options);
    if (this.optionsText === text) return true;
    try { writeFile(this.optionsFile, text); this.optionsText = text; return true; }
    catch (error) { this.report(error); return false; }
  }


  sessionSnapshot(projectId, sessionId) {
    return sessionId ? liveSessionSnapshots.get(this.sessionKey(projectId, sessionId)) : null;
  }

  // What a start of `agent` runs with. The seat's own CLI always gets the owner's choice, whatever the last look at that CLI
  // said: the start looks for the program itself and says what is wrong.
  leadOptions(projectId, agent, { remote = false, position = null } = {}) {
    const info = positionSeats(this.seatsInfo(projectId), position);
    if (!info) return null;
    const model = info.effective[info.lead]?.model;
    if (!remote && !(model && agentOfModel(model) === agent)) return info.leads[agent] ?? null;
    return modelSeats.leadOptions(info.effective, agent, { ...info.installed, [agent]: true }, info.catalog, info.lead, info.routing.remote);
  }

  dispatchSeats(projectId) {
    const info = this.seatsInfo(projectId);
    const remote = this.getProjects().some(project => project.id === projectId && project.kind === 'ssh');
    return this.roleSeats(info?.effective, info, remote);
  }

  roleSeats(map, info, remote, onCard) {
    let folder;
    const seats = buildSeatSnapshot(map, info?.catalog, info?.roles, {
      remote, lead: info?.lead, issues: info?.issues,
      localCard: remote ? undefined : (key, text) => {
        try { const file = this.writeRendered(key, text); folder = this.renderedDir; onCard?.(key, text, file); }
        catch (error) { this.report(error); }
      },
    });
    if (folder && seats?.[info.lead]) seats[info.lead].roleDir = folder;
    return seats;
  }

  // Who takes part in a discussion of this project, and on which model and depth: { people } in order or { refused } in words.
  planDiscussion(projectId, fields) { return planDiscussion(this.seatsInfo(projectId), fields); }

  leadAgent(projectId) { return this.seatsInfo(projectId)?.leadAgent ?? null; }


  observeModels(family, rows) { this.modelCatalog.accept(family, rows); }

  // A session runs the program that was installed as it opened. After an update its list says nothing of the installed one.
  trackModelRuntime(runtime, { family, local, runtimes }) {
    const installed = () => this.cliVersion?.(family) ?? null, opened = installed();
    runtime.runsInstalled = () => opened !== null && opened === installed();
    return trackModelRuntime(runtime, { local, runtimes, observe: rows => {
      if (installed() === null || runtime.runsInstalled()) this.observeModels(family, rows);
    } });
  }

  serverChecks(project) {
    if (!this.remoteChecks.has(project)) this.remoteChecks.set(project, new Map());
    return this.remoteChecks.get(project);
  }

  remoteCatalog(project) {
    if (project?.kind !== 'ssh') return null;
    if (!this.remoteCatalogs.has(project)) {
      const key = digest(JSON.stringify([project.id, project.ssh, project.path]));
      const checks = this.serverChecks(project);
      const probes = Object.fromEntries(sshCatalogAgents.map(id => [id, async () => {
        try {
          const rows = await this.readRemoteModels?.(project.id, id);
          checks.delete(id);
          return rows;
        } catch (error) {
          checks.set(id, remoteFailure(error, checks.get(id)));
          throw error;
        }
      }]));
      const catalog = new ModelCatalog({ dataDir: path.join(this.dataDir, 'routing', 'ssh', key), probes, now: this.now, report: this.report,
        changed: () => { if (this.getProjects().includes(project)) this.publish(null); } });
      this.remoteCatalogs.set(project, catalog);
    }
    return this.remoteCatalogs.get(project);
  }

  async refreshSeats(projectId = null, terminalId = null, reason = 'manual') {
    const id = projectId ?? (terminalId && this.seatSession(terminalId)?.projectId);
    const project = this.getProjects().find(p => p.id === id);
    const remote = this.remoteCatalog(project);
    await Promise.all([
      reason === 'manual' ? this.refreshLists() : this.modelCatalog.refresh(reason, { waitForBackground: false }),
      remote?.refresh(reason),
      this.checkServer(project),
      project && this.getUsedSeatsAsync ? this.getUsedSeatsAsync(project).catch(() => []) : null,
    ]);
    const info = this.seatsInfo(projectId, terminalId, true);
    if (!info || remote) return info;
    const options = this.options, prior = isRecord(options.seatDefaultModels) ? options.seatDefaultModels : {};
    const enabled = new Set(info.seats), next = {}, moved = [];
    for (const [seatId, seat] of Object.entries(info.defaults)) {
      next[seatId] = seat.model;
      const { fallback, preferred } = adapterOfModel(seat.model).manifest.models;
      const firstRefresh = options.seatDefaultModels === undefined && preferred?.test(localModel(seat.model));
      const from = prior[seatId] || (firstRefresh ? fallback : seat.model);
      if (from !== seat.model && enabled.has(seatId)) moved.push({ seat: seatId, from, to: seat.model });
    }
    if (JSON.stringify(prior) !== JSON.stringify(next)) {
      this.options = { ...options, seatDefaultModels: next };
      this.persistOptions();
    }
    return { ...info, ...(moved.length ? { defaultsMoved: moved } : {}) };
  }

  // Asks an SSH project's server whether each checked CLI can run there; a changed answer is published.
  async checkServer(project) {
    if (project?.kind !== 'ssh' || !this.checkRemote) return;
    const checks = this.serverChecks(project);
    const answers = await Promise.all(sshCheckedAgents.map(async agent => [agent, await this.checkRemote(project.id, agent)
      .then(() => ({ ok: true }), error => remoteFailure(error, checks.get(agent)))]));
    const changed = answers.some(([agent, answer]) => JSON.stringify(checks.get(agent)) !== JSON.stringify(answer));
    for (const [agent, answer] of answers) checks.set(agent, answer);
    if (changed && this.getProjects().includes(project)) this.publish(null);
  }

  routingContext(project) {
    const entry = this.entry;
    if (!entry?.seats?.length) return null;
    const agents = this.getAgents(), installed = Object.fromEntries(agentIds().map(id => [id, !!agents[id]?.installed]));
    const cliStates = Object.fromEntries(agentIds().map(id => [id, modelSeats.cliStateOf(agents, id)]));
    const remote = this.remoteCatalog(project), remoteRefusals = {};
    let rows = [...this.modelCatalog.rows(), ...this.getModels()], defaults;
    const catalogAt = this.modelCatalog.timestamps(), catalogErrors = this.modelCatalog.errors(), catalogPending = this.modelCatalog.refreshing();
    const localRefusals = Object.fromEntries(agentIds().flatMap(id => {
      const label = adapterOf(id).manifest.label, error = catalogErrors[id];
      if (cliStates[id] === 'unknown') return [[id, `${label} is still being checked.`]];
      if (cliStates[id] === 'outdated' || error === 'cli_outdated') return [[id, `${label} is too old.`]];
      if (cliStates[id] === 'incomplete') return [[id, `${label} installation is incomplete.`]];
      if (error === 'auth_required') return [[id, `${label} is not signed in.`]];
      if (error === 'cli_required') return [[id, `${label} is not installed.`]];
      return [];
    }));
    const localCatalog = modelSeats.catalog(installed, rows, localRefusals);
    // Which CLIs can lead and give defaults. Only a program known to be missing, too old or incomplete is ruled out: a failed read
    // of its models or an old "not signed in" is told in the window and changes no seat.
    const usable = { ...installed }, absent = modelSeats.absentClis(cliStates);
    if (remote) {
      const observed = remote.rows(), errors = remote.errors(), timestamps = remote.timestamps(), checks = this.serverChecks(project), pending = remote.refreshing();
      // Keep inherited seats until the server's first answer supplies defaults of its own.
      if (sshCatalogAgents.every(agent => timestamps[agent] === null) && ![...checks.values()].some(check => check.ok || check.absent)) {
        defaults = modelSeats.defaultsFor(installed, localCatalog, roleIds(entry));
      }
      rows = rows.filter(row => !sshCatalogAgents.includes(agentOfModel(row?.resolvedModel || row?.model || row?.value || ''))).concat(observed);
      for (const agent of sshCatalogAgents) {
        absent[agent] = checks.get(agent)?.absent === true;
        const listed = observed.some(row => row.family === agent && row.listed);
        usable[agent] = listed && !absent[agent];
        installed[agent] = !errors[agent] && listed;
        if (!installed[agent] && (errors[agent] || timestamps[agent] !== null)) {
          remoteRefusals[agent] = checks.get(agent)?.reason || this.translate('远端 {agent} 未返回可用模型。', { agent: adapterOf(agent).manifest.label });
        }
        catalogAt[agent] = timestamps[agent];
        catalogPending[agent] = !!pending[agent];
        if (errors[agent]) catalogErrors[agent] = errors[agent]; else delete catalogErrors[agent];
        cliStates[agent] = remoteRefusals[agent] ? 'refused' : installed[agent] ? 'ready' : timestamps[agent] === null ? 'unknown' : 'missing';
      }
      // A checked CLI is the server's to judge: available once its check passed, not judged before the first answer.
      for (const agent of sshCheckedAgents) {
        const check = checks.get(agent);
        installed[agent] = check ? check.ok : true;
        absent[agent] = check?.absent === true;
        usable[agent] = !absent[agent];
        if (check && !check.ok) remoteRefusals[agent] = check.reason;
        cliStates[agent] = check && !check.ok ? 'refused' : 'ready';
        // Reading this computer's own list says nothing about the server's sign-in.
        delete catalogErrors[agent];
      }
    }
    const catalog = remote ? modelSeats.catalog(installed, rows, remoteRefusals) : localCatalog;
    defaults ??= modelSeats.defaultsFor(usable, catalog, roleIds(entry));
    const stored = isRecord(this.options.routing) ? { ...this.options.routing } : {};
    for (const field of ['local', 'trust']) {
      if (Object.hasOwn(stored, field) && !isRecord(stored[field])) stored[field] = {};
    }
    const restore = (raw, { expandV1 = false, ...options } = {}) => {
      if (raw === undefined || raw === null) return null;
      try {
        let { config } = cleanConfig(raw, entry, catalog, { stored: true, ...options });
        if (expandV1) config = expandV1Team(config);
        return validateTeam(resolveTeam(entry, config, defaults), entry) ? null : config;
      } catch { return null; }
    };
    const template = restore(stored.template);
    return { entry, agents, installed, usable, absent, cliStates, catalog, catalogAt, catalogErrors, catalogPending, remoteRefusals, defaults, stored, restore,
      template: template ?? emptyConfig(), invalidTemplate: stored.template != null && !template,
      // The template and an SSH project's settings have no file: a save names the stored version it started from by these.
      savedDigests: { template: configDigest(stored.template ?? null), ...(remote && { project: configDigest(stored.local?.[project.id] ?? null) }) } };
  }

  routingSelection(context, project, review = false, rawUsedSeats) {
    const { entry, catalog, defaults, restore, template } = context;
    let { stored } = context;
    if (project && project.kind !== 'ssh' && project.path) this.projectPaths.set(project.id, project.path);
    const file = project && project.kind !== 'ssh' ? readRouting(project.path, entry, catalog, defaults) : { digest: null };
    if (file.digest && project) this.routingSeen.add(project.id);
    let trust = project && Object.hasOwn(stored.trust || {}, project.id) ? stored.trust[project.id] : null;
    if (project && project.kind !== 'ssh' && !trust && file.config && lookupPathTrust(stored, project.path)?.digest === file.digest) {
      stored = this.inheritPathTrust(context, project, file);
      trust = Object.hasOwn(stored.trust || {}, project.id) ? stored.trust[project.id] : null;
    }
    // Both copies use the same migration. The original digest still detects every external edit.
    const accepted = trust?.config && trust.digest === file.digest
      ? restore(trust.config, { legacyCopies: file.legacyCopies, expandV1: file.version === 1 })
      : undefined;
    // A depth the file leaves open stays the one that was accepted, whatever the model's default is now.
    for (const id of accepted && file.openDepths || []) {
      const seat = file.config.roles[id], prior = accepted.roles[id];
      if (prior?.model === seat.model) seat.effort = prior.effort;
    }
    const { config, source, reason } = routingState(project, file, stored, this.routingSeen.has(project?.id), accepted);
    const expandAccepted = source.layer === 'accepted' && !isTrustV2(stored, project?.id, trust);
    const active = source.layer === 'file' ? config : restore(config, { expandV1: expandAccepted });
    if (config != null && !active) {
      source.layer = 'template';
      source.notice = 'invalid-local';
    }
    if (!active && context.invalidTemplate && !source.notice) source.notice = 'invalid-template';
    const rawUsed = rawUsedSeats !== undefined ? rawUsedSeats : project ? this.getUsedSeats(project) : [];
    const usedSeats = project ? rawUsed.filter(id => movedToLibrary.has(id) && entry.library?.includes(id)) : [];
    const current = active ?? template, resolved = withHistoricalRoles(entry, current, defaults, usedSeats);
    if (review && file.config && source.state !== 'trusted') {
      source.review = this.routingReview(project, file, reason, resolved, context, usedSeats);
    }
    return { config: resolved === current ? active : resolved, source, file, usedSeats };
  }

  routingReview(project, file, reason, active, { entry, defaults, catalog }, usedSeats) {
    const key = JSON.stringify([routingWatch(project.path).signature, file.digest, reason, file.config, active, catalog, usedSeats]);
    const cached = this.routingReviews.get(project.id);
    if (cached?.entry === entry && cached.key === key) return structuredClone(cached.review);
    const proposed = withHistoricalRoles(entry, file.config, defaults, usedSeats);
    const next = resolveTeam(entry, proposed, defaults), previous = resolveTeam(entry, active, defaults);
    const review = reviewFile(file, reason, next, previous, catalog, active.discussion);
    this.routingReviews.set(project.id, { entry, key, review });
    return structuredClone(review);
  }

  // What the settings say, whatever runs: runningSeats adds the conversation of one terminal.
  seatsInfoWithContext(project, review, context, rawUsedSeats) {
    if (!context) return null;
    const { entry, installed, usable, absent, catalog, defaults, template } = context, lead = entry.seats[0];
    const { config, source } = this.routingSelection(context, project, review, rawUsedSeats);
    const activeConfig = config ?? template;
    const team = resolveTeam(entry, activeConfig, defaults), effective = team.effective;
    const roles = team.team.map(item => item.row);
    const remote = project?.kind === 'ssh';
    const leadConfig = modelSeats.leadConfiguration(effective, lead, usable, catalog, remote, absent);
    const issues = modelSeats.seatIssues(effective, catalog, remote, {
      installed, agents: context.agents, cliStates: context.cliStates, catalogAt: context.catalogAt,
      catalogErrors: context.catalogErrors, catalogPending: context.catalogPending, remoteRefusals: context.remoteRefusals,
    });
    const saved = project && savedLeads(project, activeConfig, lead), looking = remote ? [] : this.stillLooked(context.agents);
    const leadPending = !activeConfig.roles[lead]?.model && modelSeats.leadMayChange(leadConfig.leadAgent, looking);
    return { seats: team.seats, roles, shippedOrder: team.shippedOrder, lead, authors: team.authors, fresh: team.fresh,
      ...(saved && { savedLeads: saved }), ...(looking.length && { looking }), ...(leadPending && { leadPending }),
      ...leadConfig, defaults, template, config, routing: source, conductor: !!activeConfig.conductor,
      positions: activeConfig.conductor && !remote && team.researchLead.row.enabled ? { ...SEAT_OF } : null,
      effective, current: null, currentRoles: null, savedDigests: context.savedDigests,
      catalog, installed, cliStates: context.cliStates, issues,
      catalogAt: context.catalogAt, catalogErrors: context.catalogErrors, catalogPending: context.catalogPending, remoteRefusals: context.remoteRefusals };
  }

  runningSeats(info, project, binding) {
    if (!info || !project || binding?.projectId !== project.id) return info;
    const { lead, effective, roles } = info, applied = project.kind === 'ssh' ? binding.appliedRouting : null;
    const runningLead = currentLead(binding.confirmedLead, this.sessionSnapshot(binding.projectId, binding.sessionId)?.seatsMap?.[lead]);
    const current = runningLead ? { ...(applied?.effective ?? effective), [lead]: runningLead } : null;
    return { ...info, conductor: applied?.conductor ?? info.conductor, current, currentRoles: current ? applied?.roles ?? roles : null };
  }

  seatsCacheStamp(project, usedSeats) {
    const remote = project?.kind === 'ssh';
    let watchSig = '';
    if (project && !remote) {
      const sig = routingWatch(project.path).signature;
      if (sig) {
        const parts = sig.split(':');
        if (parts.length !== 5) return null;
        try {
          const cutoff = BigInt(Math.floor(this.now())) * 1_000_000n - SEATS_RACY_NS;
          if (BigInt(parts[3]) >= cutoff || BigInt(parts[4]) >= cutoff) return null;
        } catch { return null; }
      }
      // No file reads differently once this store has seen one: it was deleted.
      watchSig = sig || this.routingSeen.has(project.id);
    }
    const agents = this.getAgents();
    const agentSig = agentIds().map(id => [modelSeats.cliStateOf(agents, id), agents?.[id]?.installed ?? null]);
    const remoteCatalog = remote ? this.remoteCatalog(project) : null;
    const remoteSig = remote ? [remoteCatalog?.rows(), remoteCatalog?.timestamps(), remoteCatalog?.errors(), remoteCatalog?.refreshing(), [...this.serverChecks(project)]] : null;
    return JSON.stringify([project?.id ?? null, project?.kind ?? null, project?.path ?? null, watchSig, agentSig, this.stillLooked(agents), savedPrograms(project),
      this.modelCatalog.rows(), this.modelCatalog.timestamps(), this.modelCatalog.errors(), this.modelCatalog.refreshing(), this.getModels(), usedSeats, remoteSig]);
  }

  seatsInfo(projectId = null, terminalId = null, review = false) {
    if (!terminalId && !review && this.publishing?.has(projectId)) return this.publishing.get(projectId);
    const binding = terminalId ? this.seatSession(terminalId) : null;
    const project = this.getProjects().find(item => item.id === (projectId ?? binding?.projectId));
    const position = terminalId && project ? this.positionOf(project.id, terminalId) : null;
    return this.runningSeats(positionSeats(this.projectSeats(project, review), position), project, binding);
  }

  // The position a session has: its spec's, else that of its pane.
  positionFor(projectId, spec) {
    return spec?.position ?? (spec?.terminalId ? this.positionOf(projectId, spec.terminalId) : null);
  }

  // One answer for every view, team chat and start that asks while nothing it is made from has changed.
  projectSeats(project, review) {
    const usedSeats = project ? this.getUsedSeats(project) : null;
    const stamp = this.seatsCacheStamp(project, usedSeats), cacheKey = JSON.stringify([project?.id ?? null, review]);
    const cached = stamp ? this.seatsCache.get(cacheKey) : null;
    if (cached && cached.options === this.options && cached.stamp === stamp) return cached.value;
    const value = this.seatsInfoWithContext(project, review, this.routingContext(project), usedSeats ?? undefined);
    // The window edits the template beside an SSH project too: it gets the answer it has without a project, made from what was read already.
    if (value && review && project?.kind === 'ssh') {
      const own = this.projectSeats(null, true);
      value.thisComputer = Object.fromEntries(THIS_COMPUTER.map(key => [key, own[key]]));
    }
    if (stamp && value) {
      this.seatsCache.delete(cacheKey);
      this.seatsCache.set(cacheKey, { options: this.options, stamp, value });
      if (this.seatsCache.size > SEATS_CACHE_LIMIT) this.seatsCache.delete(this.seatsCache.keys().next().value);
    }
    return value;
  }

  sessionRoles(projectId, sessionId) {
    const snapshot = this.sessionSnapshot(projectId, sessionId);
    if (snapshot && Object.hasOwn(snapshot, 'roles')) return structuredClone(snapshot.roles);
    return this.seatsInfo(projectId)?.roles.slice().sort((a, b) => Number(b.enabled) - Number(a.enabled)) ?? null;
  }

  applyRoutingOptions(routing) {
    const old = this.options, next = { ...routing };
    if (next.v2 === undefined) delete next.v2;
    this.options = { ...old, routing: next };
    this.seatsCache.clear();
    const restore = () => {
      this.options = old;
      this.seatsCache.clear();
      this.persistOptions();
    };
    if (!this.persistOptions()) { restore(); throw new Error('Routing options are unwritable.'); }
    return restore;
  }

  saveRoutingOptions(context, patch, savedProjectId) {
    try { this.applyRoutingOptions({ ...context.stored, ...patch }); }
    catch { return routingFailure('file-unwritable'); }
    return this.routingChanged(savedProjectId);
  }

  routingChanged(savedProjectId) {
    this.publish(savedProjectId);
    return { ok: true };
  }

  trustedPatch(stored, id, projectPath, fileDigest, config, { v1 = false, by, first = false } = {}) {
    const at = this.now(), changes = leadChanges(first ? null : stored.trust?.[id], config, by);
    const local = { ...stored.local }; delete local[id];
    const trust = { ...stored.trust, [id]: { digest: fileDigest, config, at, ...(changes.length && { changes }) } };
    const v2 = readV2Markers(stored);
    delete v2.local[id];
    if (v1) delete v2.trust[id];
    else v2.trust[id] = trustDigest(fileDigest, config);
    const trustByPath = recordPathTrust(stored.trustByPath, projectPath, fileDigest, at);
    return { local, trust, v2: packV2Markers(v2), ...(trustByPath && { trustByPath }) };
  }

  inheritPathTrust(context, project, file) {
    const v1 = file.version === 1 && Boolean(file.rawConfig);
    const routing = { ...context.stored, ...this.trustedPatch(context.stored, project.id, project.path, file.digest, v1 ? file.rawConfig : file.config, { v1 }) };
    if (this.optionsReadable) {
      try { this.applyRoutingOptions(routing); context.stored = this.options.routing; }
      catch { /* Keep reads non-throwing; routingState still honors the matched path trust. */ }
    }
    return context.stored;
  }

  writeProjectRouting(context, project, config, base, savedByOwner = false, by) {
    const { entry, catalog, defaults, stored } = context, id = project.id;
    let written;
    const result = writeRouting(project.path, config, base, [entry, catalog, defaults], (digest, cleaned) => {
      written = digest;
      return this.applyRoutingOptions({ ...stored, ...this.trustedPatch(stored, id, project.path, digest, cleaned, { by, first: base === null }) });
    });
    if (!result.ok) return result;
    this.routingWatchers.get(project.path)?.accept(routingWatch(project.path).signature);
    // The digest of the file this save wrote: what a reader finds later may already be another writer's.
    return { ...this.routingChanged(savedByOwner ? id : undefined), digest: written };
  }

  acceptProjectRouting(context, project, file) {
    const id = typeof project === 'string' ? project : project.id;
    const projectPath = typeof project === 'string'
      ? this.getProjects().find(item => item.id === id && item.kind !== 'ssh')?.path
      : project.kind !== 'ssh' ? project.path : null;
    const v1 = file.version === 1 && Boolean(file.rawConfig);
    return this.saveRoutingOptions(context, this.trustedPatch(context.stored, id, projectPath, file.digest, v1 ? file.rawConfig : file.config, { v1 }));
  }

  // Takes back, in one write, the trust of a first save whose file never came to be (team-edit.cjs settle), also the one kept by path.
  dropUnwrittenTrust(context, project) {
    const { stored } = context, { [project.id]: dropped, ...trust } = stored.trust, v2 = readV2Markers(stored), trustByPath = { ...stored.trustByPath };
    delete v2.trust[project.id];
    if (lookupPathTrust(stored, project.path)?.digest === dropped.digest) delete trustByPath[canonicalPath(project.path)];
    return this.saveRoutingOptions(context, { trust, v2: packV2Markers(v2), trustByPath });
  }

  seedProjectRouting(project) {
    if (!this.optionsReadable || !project || project.kind === 'ssh' || this.routingSeedTried.has(project.id)) return false;
    const { id } = project;
    try {
      const context = this.routingContext();
      if (!context) return false;
      const { entry, catalog, defaults, stored, restore, template } = context;
      const hasTrust = Object.hasOwn(stored.trust || {}, id);
      if (hasTrust) { this.routingSeedTried.add(id); return false; }
      const pathTrust = lookupPathTrust(stored, project.path);
      if (!pathTrust && context.invalidTemplate) return false;
      const file = readRouting(project.path, entry, catalog, defaults);
      if (!file.error && file.config && pathTrust?.digest === file.digest) {
        this.routingSeedTried.add(id);
        return this.acceptProjectRouting(context, project, file).ok;
      }
      if (context.invalidTemplate) return false;
      this.routingSeedTried.add(id);
      if (file.error || file.digest === null) return false;
      const raw = Object.hasOwn(stored.local || {}, id) ? stored.local[id] : null, local = restore(raw);
      if (raw != null && !local) return false;
      const config = compactConfig(entry, local ?? template, defaults);
      // Compare in the parsed form used by the writer's trust record.
      const parsed = cleanConfig(config, entry, catalog, { stored: true, file: true });
      if (file.ignored.length || parsed.ignored.length || !isDeepStrictEqual(file.config, parsed.config)) return false;
      return this.acceptProjectRouting(context, project, file).ok;
    } catch (error) { this.report(error); return false; }
  }

  checkSaveCeilings(team, config, context, { remote = false, checkSshGuide = false } = {}) {
    const { entry, installed, usable, catalog } = context, lead = entry.seats[0];
    for (const role of team.roles) {
      if (!role.enabled && role.source !== 'custom' && !Object.hasOwn(config.roles, role.id)) continue;
      const bytes = Math.max(
        role.definition ? Buffer.byteLength(roleDefinitionText(role)) : 0,
        role.definitionEnglish ? Buffer.byteLength(roleDefinitionText({ ...role, definition: role.definitionEnglish })) : 0,
      );
      if (bytes > ROLE_CARD_MAX_BYTES) {
        return routingFailure('role-card-too-large', { role: role.id, field: 'definition.description', bytes, limit: ROLE_CARD_MAX_BYTES,
          message: `Role "${role.name}" description is too large (${kbText(bytes)}; limit 256 KB). Shorten the role description.` });
      }
    }
    const fileBytes = Buffer.byteLength(serializeRouting(config));
    if (fileBytes > ROUTING_MAX_BYTES) {
      return routingFailure('too-large', { bytes: fileBytes, limit: ROUTING_MAX_BYTES,
        message: `Routing settings are too large (${mbText(fileBytes)}; limit 4 MB). Shorten role descriptions or remove some roles.` });
    }
    const leadConfig = modelSeats.leadConfiguration(team.effective, lead, usable, catalog, remote);
    const seatBytes = maxSeatSnapshotBytes(team.effective, catalog, team.roles, {
      lead, leads: leadConfig.leads, roleDir: this.renderedDir, remote, includeRemote: checkSshGuide,
    });
    if (seatBytes > SEAT_BYTES) {
      return routingFailure('seat-map-too-large', { bytes: seatBytes, limit: SEAT_BYTES,
        message: `Enabled team seat map is too large (${kbText(seatBytes)}; limit 15 KB). Disable some roles or shorten role IDs or model names.` });
    }
    if (remote || checkSshGuide) {
      const guide = this.renderedGuide({ ...team, lead, installed, catalog, routing: { remote: true } }, team.effective, worstSessionLead(), true, WORST_WEIGHTS_UTF8);
      const guideBytes = Buffer.byteLength(guide.text);
      const guideJsonBytes = Buffer.byteLength(JSON.stringify(guide.text)) + WEIGHTS_JSON_ESCAPE_DELTA;
      if (guideBytes > MAX_SSH_GUIDE_BYTES || guideJsonBytes > MAX_SSH_GUIDE_JSON_BYTES) {
        const overRaw = guideBytes > MAX_SSH_GUIDE_BYTES;
        const measured = overRaw ? guideBytes : guideJsonBytes;
        return routingFailure('ssh-guide-too-large', { bytes: measured, limit: overRaw ? MAX_SSH_GUIDE_BYTES : MAX_SSH_GUIDE_JSON_BYTES,
          message: `SSH routing guide is too large (${mbText(measured)}; limit 4 MB). Disable some roles or shorten role descriptions.` });
      }
    }
    return null;
  }

  // check: only says whether these settings would be saved, and as what (`config`). by: the change of the lead ({ id, seat }) that saves a
  // project's settings, listed with their trust (leadChanges) for as long as the project has its file.
  setRouting(scope, projectId, raw, base, { check = false, by } = {}) {
    const project = this.getProjects().find(item => item.id === projectId);
    if (scope !== 'template' && (scope !== 'project' || !project)) throw new Error('Invalid routing scope or project.');
    const context = this.routingContext(scope === 'project' ? project : null);
    if (!context) return routingFailure('unknown-seat');
    const { entry, catalog, defaults, stored } = context;
    const current = scope === 'project' ? this.routingSelection(context, project) : null;
    if (current && project.kind !== 'ssh' && current.file.digest !== base) return routingFailure('file-changed');
    // A caller that knows no stored version (base null) keeps the plain save.
    const versioned = typeof base === 'string', saved = result => versioned && result.ok ? { ...result, digest: configDigest(config) } : result;
    if (versioned && (!current || project.kind === 'ssh') && context.savedDigests[scope] !== base) return routingFailure('file-changed');
    let config, team;
    try {
      // A save that does not name the setting of discussions leaves it as it is; null clears it.
      if (isRecord(raw) && !Object.hasOwn(raw, 'discussion') && current?.config?.discussion) raw = { ...raw, discussion: current.config.discussion };
      ({ config } = cleanConfig(raw, entry, catalog, { remote: scope === 'project' && project.kind === 'ssh',
        saved: (current?.config ?? context.template).roles }));
      // The dialog omits library roles set to their shipped default (disabled).
      for (const id of current?.usedSeats ?? []) {
        const role = config.roles[id];
        if (role?.enabled === undefined) config.roles[id] = { ...role, enabled: false };
      }
      // Two positions and the setting of discussions are a local project's own choice.
      if (scope === 'template' || project.kind === 'ssh') { delete config.roles[RESEARCH_LEAD]; delete config.discussion; }
      team = resolveTeam(entry, config, defaults);
      const invalid = validateTeam(team, entry);
      if (invalid) return invalid;
      config = compactConfig(entry, config, defaults);
    } catch (error) {
      const code = ['unknown-key', 'bad-format'].includes(error.code) ? 'invalid-role' : error.code || 'invalid-role';
      return routingFailure(code, error);
    }
    const ceiling = this.checkSaveCeilings(team, config, context, {
      remote: scope === 'project' && project.kind === 'ssh',
      checkSshGuide: scope === 'template',
    });
    if (ceiling) return ceiling;
    if (check) return { ok: true, config: cleanConfig(config, entry, catalog, { stored: true, file: true }).config };
    if (scope === 'template') {
      const v2 = readV2Markers(stored);
      v2.template = configDigest(config);
      return saved(this.saveRoutingOptions(context, { template: config, v2: packV2Markers(v2) }));
    }
    if (project.kind === 'ssh') {
      const v2 = readV2Markers(stored);
      v2.local[project.id] = configDigest(config);
      // Saved for this project: its running lead moves to the seat's CLI at idle, as a local project's does.
      return saved(this.saveRoutingOptions(context, { local: { ...stored.local, [project.id]: config }, v2: packV2Markers(v2) }, project.id));
    }
    return this.writeProjectRouting(context, project, config, base, true, by);
  }

  resolveRouting(projectId, action, digest) {
    const project = this.getProjects().find(item => item.id === projectId), context = this.routingContext();
    if (!project || project.kind === 'ssh' || !context) return routingFailure('action-unavailable');
    const { entry, stored, template } = context;
    const { config, source, file } = this.routingSelection(context, project);
    if (file.digest !== digest) return routingFailure('file-changed');
    if (action === 'overwrite' && ['link', 'not-file'].includes(file.error?.code)) return routingFailure('file-unwritable');
    if (!source.actions.includes(action)) return routingFailure('action-unavailable');
    if (action === 'overwrite') {
      return this.writeProjectRouting(context, project, compactConfig(entry, config ?? template, context.defaults), digest);
    }
    if (action === 'keep') {
      const trust = stored.trust || {};
      const previous = Object.hasOwn(trust, projectId) && isRecord(trust[projectId]) ? trust[projectId] : {};
      return this.saveRoutingOptions(context, { trust: { ...trust, [projectId]: { ...previous, rejected: digest, at: this.now() } } });
    }
    const team = resolveTeam(entry, file.config, context.defaults);
    const ceiling = this.checkSaveCeilings(team, file.config, context);
    if (ceiling) return ceiling;
    return this.acceptProjectRouting(context, project, file);
  }

  renderedGuide(seats, map, sessionLead, remote, weights) {
    const entry = this.entry;
    const rendered = renderRoutingGuide(entry.text, { ...seats, map, sessionLead });
    let text = weights ? rendered.trimEnd() + '\n\n### Adopted routing weights\n\n' + weights + '\n' : rendered;
    if (remote) {
      const markers = seats.roles.filter(role => role.enabled && role.kind !== 'lead').map(role => {
        const card = roleDefinitionText(role);
        return roleCardMarker(roleCardKey(card), card);
      });
      if (markers.length) text = text.trimEnd() + '\n\n<!-- agentrix:role-cards -->\n' + markers.join('\n') + '\n<!-- /agentrix:role-cards -->\n';
    }
    if (remote) return { path: '{AGENTRIX_ROUTING}', text };
    try { return { path: this.writeRendered(digest(text).slice(0, 32), text), text }; }
    catch (error) {
      this.report(error);
      return { path: entry.path, text: entry.text };
    }
  }

  writeRendered(key, text) {
    for (const folder of [path.dirname(this.renderedDir), this.renderedDir]) {
      const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error('Invalid routing guide directory.');
    }
    const file = path.join(this.renderedDir, key + '.md'), size = Buffer.byteLength(text);
    const inspect = () => {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw new Error('Invalid rendered routing guide.');
      if (!stat || stat.size !== size) return { stat, same: false };
      try { return { stat, same: fs.readFileSync(file, 'utf8') === text }; }
      catch (error) {
        if (['ENOENT', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) return { stat, same: false };
        throw error;
      }
    };
    for (let attempt = 0; ; attempt++) {
      const { stat, same } = inspect();
      if (same) {
        if (this.now() - stat.mtimeMs < RENDERED_TOUCH_MS) return file;
        const now = new Date(this.now());
        try {
          if (process.platform === 'win32') fs.chmodSync(file, 0o600);
          fs.utimesSync(file, now, now);
        } catch (error) {
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        }
        break;
      }
      try {
        if (stat) try { fs.chmodSync(file, 0o600); } catch {}
        writeFile(file, text);
        break;
      } catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        // Another writer may have just created and marked the same content read-only (Windows rename onto 0o444 fails EPERM).
        if (inspect().same) break;
        if (attempt >= 4) throw error;
        try { fs.chmodSync(file, 0o600); } catch {}
      }
    }
    try { fs.chmodSync(file, 0o444); } catch { /* A read-only mode is best effort. */ }
    return file;
  }

  // `team`: the project's seats, whose workers and cards a start reads from the seat file, with the session's own seat as the lead's. The
  // Researcher (`seats`) reads no guide: it tells how to conduct a team.
  launchSnapshot(remote, seats, agent, weights, sessionLead, onCard, team = seats) {
    const leadAgent = agent || seats?.leadAgent;
    const lead = seats?.leads[leadAgent];
    const seatsMap = seats ? { ...seats.effective, ...(lead && { [seats.lead]: lead }) } : null;
    const agentSeats = this.roleSeats(team ? { ...team.effective, ...(lead && { [team.lead]: lead }) } : null, team, remote, onCard);
    const roles = seats?.roles.slice().sort((a, b) => Number(b.enabled) - Number(a.enabled)) ?? null;
    const guide = seats?.conductor && seats.lead !== RESEARCH_LEAD ? this.renderedGuide(seats, seatsMap, sessionLead, remote, weights) : null;
    // A lead that is not settled yet is none the conversation could be moved from.
    const configuredLead = seats?.leadPending ? null : seats?.leadAgent;
    return { seatsMap, agentSeats, roles, guide, remote, conductor: seats?.conductor === true, configuredLead };
  }

  renderedFileState(file) {
    const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!info?.isFile()) return null;
    return { sig: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.mode}`, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs };
  }

  sharedLaunchSnapshot(projectId, remote, seats, agent, weights, sessionLead, team = seats) {
    const renderKey = digest(JSON.stringify([projectId, remote, agent, sessionLead, seats?.conductor === true, weights, seats?.effective, team?.roles, seats?.catalog, seats?.issues]));
    const cached = this.renderedSnapshots.get(renderKey);
    if (cached) {
      if (!remote && cached.files.length) {
        const cutoff = BigInt(Math.floor(this.now())) * 1_000_000n - SEATS_RACY_NS;
        for (const item of cached.files) {
          const cur = this.renderedFileState(item.file);
          if (!cur || !item.state || cur.sig !== item.state.sig || cur.mtimeNs >= cutoff || cur.ctimeNs >= cutoff) {
            try { this.writeRendered(item.key, item.text); item.state = this.renderedFileState(item.file); }
            catch (error) { this.report(error); }
          }
        }
      }
      this.renderedSnapshots.delete(renderKey);
      this.renderedSnapshots.set(renderKey, cached);
      return cached.snapshot;
    }
    const files = [];
    const record = (key, text, file) => { if (file) files.push({ key, text, file, state: this.renderedFileState(file) }); };
    const snapshot = this.launchSnapshot(remote, seats, agent, weights, sessionLead, remote ? undefined : record, team);
    if (!remote && snapshot.guide && snapshot.guide.path !== this.entry?.path) {
      record(digest(snapshot.guide.text).slice(0, 32), snapshot.guide.text, snapshot.guide.path);
    }
    this.renderedSnapshots.set(renderKey, { snapshot, files });
    if (this.renderedSnapshots.size > MAX_LAUNCHES) this.renderedSnapshots.delete(this.renderedSnapshots.keys().next().value);
    return snapshot;
  }

  launch(project, remote = false, sessionId = null, { agent = null, started = false, spec, position = this.positionFor(project.id, spec) } = {}) {
    if (!remote && project.kind !== 'ssh') {
      this.seedProjectRouting(this.getProjects().find(item => item.id === project.id && item.path === project.path));
    }
    const team = this.seatsInfo(project.id), seats = positionSeats(team, position), conductor = seats?.conductor === true;
    const weights = conductor ? String(this.routingNote() || '').slice(0, 8192) : '';
    const sessionLead = guideLead(agent, spec);
    const key = digest(JSON.stringify([project.id, remote, sessionId, agent, sessionLead, conductor, weights, seats?.effective, team?.roles, seats?.catalog, seats?.issues]));
    const frozen = this.sessionSnapshot(project.id, sessionId);
    const current = () => this.sharedLaunchSnapshot(project.id, remote, seats, agent, weights, sessionLead, team);
    const snapshot = frozen || this.launches.get(key)?.snapshot || current();
    // A live note can refer to a newer guide without replacing the conversation's original seats or its startup file.
    let guide = conductor ? snapshot.guide : null;
    if (conductor && frozen && (sessionLead || !guide)) guide = current().guide;
    if (!frozen) this.rememberLaunch(key, project.id, sessionId, snapshot);
    if (sessionId && started && !frozen) this.freezeLaunch(project.id, sessionId, snapshot);
    if (guide && !remote) this.sessionSnapshot(project.id, sessionId)?.files.add(guide.path);
    return { conductor, seatsMap: snapshot.seatsMap, agentSeats: snapshot.agentSeats, roles: snapshot.roles,
      guide, ...(position && { position }),
      note: launchNote({ conductor, remote, guidePath: guide?.path, roles: positionRoles(snapshot.roles, position) ?? false, ownerWords: ownerWords(remote), position }) };
  }

  // The guide of an SSH project's team as it is now, for a server whose session is already open: the cards of its roles ride
  // in it (renderedGuide), and the card of a role added or redefined since the session opened is nowhere else on the server.
  remoteGuide(projectId, agent, spec) {
    const seats = this.seatsInfo(projectId);
    if (seats?.conductor !== true) return null;
    return remoteGuide(this.sharedLaunchSnapshot(projectId, true, seats, agent, String(this.routingNote() || '').slice(0, 8192), guideLead(agent, spec)).guide);
  }

  sessionKey(projectId, sessionId) {
    return JSON.stringify([canonical(this.dataDir), projectId, sessionId]);
  }

  freezeLaunch(projectId, sessionId, snapshot) {
    const roleDir = Object.values(snapshot.agentSeats ?? {}).find(seat => seat.roleDir)?.roleDir;
    const files = new Set(roleDir ? Object.values(snapshot.agentSeats).flatMap(seat => seat.card ? [path.join(roleDir, seat.card + '.md')] : []) : []);
    liveSessionSnapshots.set(this.sessionKey(projectId, sessionId), { ...structuredClone(snapshot), files });
  }

  rememberLaunch(key, projectId, sessionId, snapshot) {
    this.launches.delete(key);
    this.launches.set(key, { projectId, sessionId, snapshot });
    if (this.launches.size > MAX_LAUNCHES) this.launches.delete(this.launches.keys().next().value);
  }

  endSession(projectId, sessionId) {
    if (!sessionId) return;
    liveSessionSnapshots.delete(this.sessionKey(projectId, sessionId));
    for (const [key, launch] of this.launches) {
      if (launch.projectId === projectId && launch.sessionId === sessionId) this.launches.delete(key);
    }
  }

  // Drops the frozen sessions of this store's data folder whose project `gone` names: a removed project runs none.
  forgetSessions(gone) {
    const owner = canonical(this.dataDir);
    for (const key of liveSessionSnapshots.keys()) {
      const [dir, projectId] = JSON.parse(key);
      if (dir === owner && gone(projectId)) liveSessionSnapshots.delete(key);
    }
  }

  // The enabled seats of a conductor project as one line, from the saved routing or from the map and roles a session started with;
  // null in native mode, where no seats are told.
  seatTable(projectId, map = null, roles = null, info = this.seatsInfo(projectId)) {
    if (!info?.conductor) return null;
    const seats = map ?? info.effective;
    return (roles ?? info.roles).filter(role => role.enabled !== false && seats?.[role.id]).map(role => {
      const seat = dispatchChoice(seats[role.id], info.catalog, info.routing?.remote ?? info.remote);
      const ultracode = allowsUltracode(seat.model, role.id === info.lead) && seat.ultracode;
      return `${role.name} (${role.id}): ${modelWords({ ...seat, ultracode })}`;
    }).join('; ') || null;
  }

  // The facts a launch or an accepted message conveyed. A resumed channel's startup file alone says
  // nothing about what the existing conversation has heard.
  noticeState(projectId, spec, info = this.seatsInfo(projectId)) {
    if (!info) return null;
    const roles = positionRoles(info.roles, this.positionFor(projectId, spec)) ?? [];
    const seats = this.seatTable(projectId, info.effective ?? info.agentSeats, roles.filter(role => role.kind !== 'lead'),
      spec?.kind === 'ssh' ? { ...info, remote: true } : info);
    const team = info.conductor ? [seats, roleTable(roles)].filter(Boolean).join('\n') : null;
    return { conductor: !!info.conductor, team, settings: guideLead(spec?.agent, spec) };
  }

  guidePathFor(project, sessionId, agent, spec, info, freeze = false) {
    if (!info?.conductor) return null;
    const remote = project.kind === 'ssh';
    const full = info.leads ? info : { ...this.seatsInfo(project.id), ...info };
    if (!remote && freeze && !this.sessionSnapshot(project.id, sessionId)) {
      return this.launch(project, false, sessionId, { agent, started: true, spec }).guide?.path ?? null;
    }
    if (this.positionFor(project.id, spec) === 'researcher') return null;
    const weights = String(this.routingNote() || '').slice(0, 8192);
    const guide = this.sharedLaunchSnapshot(project.id, remote, full, agent, weights, guideLead(agent, spec)).guide;
    if (!guide) return null;
    if (remote) return `~/.local/state/agentrix/ssh-routing/${digest(guide.text)}/model-routing.md`;
    this.sessionSnapshot(project.id, sessionId)?.files.add(guide.path);
    return guide.path;
  }

  // A missing receipt is not evidence of delivery, even when the launch snapshot has been retired.
  teamChange(project, sessionId, told, spec, info = this.seatsInfo(project.id), state = this.noticeState(project.id, spec, info)) {
    if (!state?.conductor) return null;
    const { team } = state;
    const known = typeof told === 'string' ? told : told?.team;
    const settingsChanged = !!told?.settings && !isDeepStrictEqual(told.settings, state.settings);
    if (known === team && (!team || !settingsChanged)) return { team, note: null };
    const remote = project.kind === 'ssh', rules = !known || settingsChanged, position = this.positionFor(project.id, spec);
    const guidePath = team ? this.guidePathFor(project, sessionId, spec?.agent, spec, info) : null;
    return { team, note: routingChangeNote(positionRoles(info.roles, position), { remote, guidePath, rules, ownerWords: ownerWords(remote), position }) };
  }

  modeNote(project, sessionId, agent, stopped = false, spec, info = this.seatsInfo(project.id)) {
    const remote = project.kind === 'ssh', position = this.positionFor(project.id, spec);
    const guidePath = this.guidePathFor(project, sessionId, agent, spec, info, true);
    return modeNote(!!info?.conductor, guidePath, remote, stopped, positionRoles(info?.roles, position) ?? false, ownerWords(remote), position);
  }

  syncRoutingWatchers() {
    const roots = new Map(this.getProjects().filter(project => project.kind !== 'ssh').map(project => [project.path, project]));
    for (const [root, watcher] of this.routingWatchers) if (!roots.has(root)) {
      watcher.stop(); this.routingWatchers.delete(root);
    }
    for (const [root, project] of roots) if (!this.routingWatchers.has(root)) {
      if (this.getUsedSeatsAsync) void this.getUsedSeatsAsync(project).catch?.(() => {});
      this.seedProjectRouting(project);
      // Publishing a seed can synchronously re-enter this scan and install the watcher.
      if (this.routingWatchers.has(root)) continue;
      const initial = routingWatch(root);
      let signature = initial.signature, timer;
      const watcher = watchRoutingRoot(root, state => {
        if (signature === state.signature) return;
        signature = state.signature;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (this.closed) return;
          try { this.routingChanged(); } catch (error) { this.report(error); }
        }, 300);
        timer.unref?.();
      }, initial, this.routingPollers);
      this.routingWatchers.set(root, {
        poll: watcher.poll,
        accept(next) { signature = next; clearTimeout(timer); },
        stop() { clearTimeout(timer); watcher.stop(); },
      });
    }
  }

  syncWatchers() {
    if (this.closed) return;
    this.syncRoutingWatchers();
    if (this.pruneProjects()) { this.launches.clear(); this.renderedSnapshots.clear(); this.seatsCache.clear(); this.persistOptions(); }
  }

  close() {
    this.closed = true;
    this.launches.clear();
    this.renderedSnapshots.clear();
    this.seatsCache.clear();
    for (const watcher of this.routingWatchers.values()) watcher.stop();
    this.routingWatchers.clear();
    for (const poller of Object.values(this.routingPollers)) poller.clear();
  }
}

function remoteGuide(guide) {
  if (!guide) return null;
  if (Buffer.byteLength(guide.text) > MAX_SSH_GUIDE_BYTES || Buffer.byteLength(JSON.stringify(guide.text)) > MAX_SSH_GUIDE_JSON_BYTES) {
    throw new Error('Routing guide exceeds the SSH size limit.');
  }
  return { key: digest(guide.text), text: guide.text };
}

module.exports = { RoutingStore, MAX_SSH_GUIDE_BYTES, MAX_SSH_GUIDE_JSON_BYTES, remoteGuide, modelRow, probeCodex, probeClaude };
