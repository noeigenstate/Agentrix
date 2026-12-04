const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { guideMetadata } = require('./guide-format.cjs');
const modelSeats = require('./model-seats.cjs');
const { adapters, adapterOf, agentIds, localModel } = require('../cli-adapters/registry.mjs');
const { support } = require('../cli-adapters/capabilities.mjs');
const { adapterOfModel, agentOfModel, allowsUltracode, resolveSeatFast } = require('./seat-rules.mjs');
const { cleanConfig, compactConfig, emptyConfig, resolveTeam, validateTeam, movedToLibrary, withHistoricalRoles } = require('./team-roles.cjs');
const { resolveMemorySeat } = require('./service-seats.cjs');
const { roleIds } = require('./role-defaults.cjs');
const { readRouting, writeRouting, routingState, reviewFile, routingWatch, lookupPathTrust, recordPathTrust } = require('./project-routing.cjs');
const { renderRoutingGuide, modelWords } = require('./guide-render.cjs');
const { roleDefinitionText, roleCardKey, roleCardMarker } = require('../agents/role-definition.cjs');
const { ModelCatalog, modelRow, trackModelRuntime } = require('./model-catalog.cjs');
const { probeCodex, probeClaude } = require('./model-probe.cjs');
const { writeFileAtomic: writeFile } = require('../../atomic-write.cjs');
const { MAX_BYTES } = require('../../shared/front-matter.cjs');
const { launchNote, modeNote, routingChangeNote } = require('./mode-notes.cjs');
const { pruneGuides } = require('./guide-cleanup.cjs');

// Closing a store's watchers does not end its running conversations.
const liveSessionSnapshots = new Map();
const digest = value => createHash('sha256').update(value).digest('hex');
const MAX_SSH_GUIDE_BYTES = MAX_BYTES;
const sshCatalogAgents = adapters().filter(({ manifest }) => manifest.models.sshRoutingCatalog).map(({ manifest }) => manifest.id);

const canonical = file => {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.replace(/\\/g, '/').toLowerCase() : resolved;
};

function dispatchChoice(choice, catalog, remote) {
  if (choice.fast !== 'ultrafast' || remote && adapterOfModel(choice.model).manifest.models.sshRoutingCatalog) return choice;
  return { ...choice, fast: resolveSeatFast(choice.fast, catalog?.find(row => row.model === choice.model)) };
}

function launchSeatMap(map, catalog, roles, localCard, remote) {
  if (!map) return null;
  const byId = new Map(roles?.map(role => [role.id, role]));
  return Object.fromEntries(Object.entries(map).map(([id, choice]) => {
    choice = dispatchChoice(choice, catalog, remote);
    const role = byId.get(id), agentModel = choice.model === 'fable' ? 'fable'
      : choice.model.includes('[') ? null : modelSeats.agentAlias(choice.model, catalog || []);
    if (!role?.definition || role.kind === 'lead') return [id, { ...choice, agentModel }];
    const text = roleDefinitionText(role), card = roleCardKey(text);
    localCard?.(card, text);
    return [id, { ...choice, agentModel, access: role.definition.access, fresh: role.fresh, card }];
  }));
}

function leadForHost({ effective, installed, catalog, lead, leads }, agent, remote) {
  const terminal = remote && adapterOf(agent)?.manifest.supports['ssh.terminal'];
  // The SSH terminal resolves its executable on the remote host.
  if (terminal && !terminal.unsupported) return modelSeats.leadOptions(effective, agent, { ...installed, [agent]: true }, catalog, lead);
  return leads[agent];
}

const routingFailure = (code, error = {}) => ({
  ok: false, code, message: error.message ?? code,
  ...(error.role && { role: error.role }), ...(error.seat && { seat: error.seat }), ...(error.field && { field: error.field }),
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

const WATCHED_ROUTING_POLL_MS = 30_000;
const FALLBACK_ROUTING_POLL_MS = 2_000;
const ROUTING_WATCH_DEBOUNCE_MS = 25;

function watchRoutingRoot(root, onChange) {
  let stopped = false, pollTimer = null, soonTimer = null, pending = null, queued = null;
  let fsWatcher = null, watchedFolder = null, last = '';
  const schedule = () => {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (stopped) return;
    pollTimer = setTimeout(poll, fsWatcher ? WATCHED_ROUTING_POLL_MS : FALLBACK_ROUTING_POLL_MS);
    pollTimer.unref?.();
  };
  const closeWatcher = () => {
    fsWatcher?.close();
    fsWatcher = null;
    watchedFolder = null;
  };
  const follow = folder => {
    if (stopped || !folder) { closeWatcher(); return; }
    if (folder === watchedFolder && fsWatcher) return;
    closeWatcher();
    let target = folder;
    try { target = fs.realpathSync.native(folder); } catch {}
    try {
      const handle = fs.watch(target, { persistent: false, recursive: false }, () => {
        if (stopped || soonTimer) return;
        soonTimer = setTimeout(() => { soonTimer = null; void poll(); }, ROUTING_WATCH_DEBOUNCE_MS);
        soonTimer.unref?.();
      });
      handle.on?.('error', () => {
        if (fsWatcher !== handle) return;
        closeWatcher();
        if (!stopped && !pending) schedule();
      });
      fsWatcher = handle;
      watchedFolder = folder;
    } catch { closeWatcher(); }
  };
  const poll = () => {
    if (stopped) return Promise.resolve(null);
    if (pending) return queued ||= pending.then(() => { queued = null; return poll(); });
    clearTimeout(pollTimer);
    pollTimer = null;
    let folder = null;
    pending = Promise.resolve().then(() => routingWatch(root)).then(state => {
      if (stopped || !state) return null;
      folder = state.folder;
      const snapshot = JSON.stringify(state);
      if (snapshot !== last) { last = snapshot; onChange(state); }
      return state;
    }).catch(() => null).finally(() => {
      pending = null;
      if (stopped) return;
      follow(folder);
      schedule();
    });
    return pending;
  };
  void poll();
  return { poll, stop() { stopped = true; clearTimeout(pollTimer); clearTimeout(soonTimer); closeWatcher(); } };
}

class RoutingStore {
  constructor({ dataDir, guideFile, getProjects = () => [], getAgents = () => ({}), routingNote = () => '', changed = () => {}, report = () => {},
    getModels = () => [], modelProbes = {}, readRemoteModels, now = Date.now, seatSession = () => null, getUsedSeats = () => [] }) {
    Object.assign(this, { dataDir, getProjects, getAgents, routingNote, changed, report, getModels, seatSession, getUsedSeats, now });
    this.renderedDir = path.join(dataDir, 'routing', 'rendered');
    this.optionsFile = path.join(dataDir, 'routing-settings.json');
    const options = loadOptions(this.optionsFile, report);
    this.options = options ?? {};
    this.optionsReadable = options !== null;
    this.routingWatchers = new Map();
    this.routingSeen = new Set();
    this.routingReviews = new Map();
    this.routingSeedTried = new Set();
    this.launches = new Map();
    this.localLeads = new Map();
    this.remoteCatalogs = new WeakMap();
    this.readRemoteModels = readRemoteModels;
    this.projectPaths = new Map();
    this.modelCatalog = new ModelCatalog({ dataDir, probes: modelProbes, now, report, changed: () => this.publish() });
    try {
      if (fs.statSync(guideFile).size > MAX_BYTES) throw new Error('Routing guide is too large.');
      const text = fs.readFileSync(guideFile, 'utf8');
      this.entry = { ...guideMetadata(text, path.basename(guideFile, '.md')), path: guideFile, text };
    } catch (error) { report(error); }
    this.migrateTeams();
    this.pruneProjects();
    this.persistOptions();
    this.pruneRenderedGuides();
  }

  publish(savedProjectId) {
    this.launches.clear();
    const moves = new Set(), leads = new Map();
    for (const project of this.getProjects()) {
      if (project.kind === 'ssh') continue;
      const seats = this.seatsInfo(project.id), previous = this.localLeads.get(project.id);
      if (!seats?.conductor || !seats.leadAgent) continue;
      leads.set(project.id, seats.leadAgent);
      if (previous !== seats.leadAgent) moves.add(project.id);
    }
    this.localLeads = leads;
    this.launchRefresh = this.changed(moves, savedProjectId);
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
    const local = Object.fromEntries(this.getProjects().flatMap(({ id }) => {
      const seatOverride = Object.hasOwn(team?.projects || {}, id);
      if (!seatOverride) return [];
      const projectRoles = modelSeats.cleanStoredSeats(team.projects[id], ids);
      return [[id, { roles: { ...roles, ...projectRoles } }]];
    }));
    this.options = { ...rest, routing: { template, local, trust: {} } };
  }

  rememberProjectPaths(projects = this.getProjects()) {
    for (const project of projects) {
      if (project && project.kind !== 'ssh' && project.id && project.path) this.projectPaths.set(project.id, project.path);
    }
  }

  pruneProjects() {
    const active = this.getProjects(), projects = new Set(active.map(project => project.id));
    this.rememberProjectPaths(active);
    let modified = false;
    for (const id of this.routingSeedTried) if (!projects.has(id)) this.routingSeedTried.delete(id);
    for (const id of this.routingSeen) if (!projects.has(id)) this.routingSeen.delete(id);
    for (const id of this.routingReviews.keys()) if (!projects.has(id)) this.routingReviews.delete(id);
    const routing = this.options.routing;
    for (const id of Object.keys(routing?.local || {})) if (!projects.has(id)) { delete routing.local[id]; modified = true; }
    for (const id of Object.keys(routing?.trust || {})) {
      if (projects.has(id)) continue;
      const record = routing.trust[id], knownPath = this.projectPaths.get(id);
      if (knownPath && typeof record?.digest === 'string' && record.digest && lookupPathTrust(routing, knownPath)?.digest !== record.digest) {
        routing.trustByPath = recordPathTrust(routing.trustByPath, knownPath, record.digest, record.at ?? this.now());
      }
      delete routing.trust[id];
      modified = true;
    }
    for (const id of this.projectPaths.keys()) if (!projects.has(id)) this.projectPaths.delete(id);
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

  leadOptions(projectId, agent, { remote = false } = {}) {
    const info = this.seatsInfo(projectId);
    if (!info || !remote) return info?.leads[agent] ?? null;
    // The SSH shell resolves the CLI on its own host.
    return modelSeats.leadOptions(info.effective, agent, { ...info.installed, [agent]: true }, info.catalog, info.lead, info.routing.remote);
  }

  // A terminal lead takes its seat only in conductor mode. In native mode it is the plain CLI, which /model and /effort change.
  terminalLead(projectId, { remote = false } = {}) {
    const info = this.seatsInfo(projectId);
    const manifest = adapterOf(info?.leadAgent)?.manifest;
    if (!info?.conductor || !manifest || !support(manifest, remote ? 'ssh.terminal' : 'terminal').ok) return null;
    const seat = this.leadOptions(projectId, info.leadAgent, { remote });
    if (!seat) return null;
    return { ...seat, seatsMap: this.dispatchSeats(projectId) };
  }

  dispatchSeats(projectId) {
    const info = this.seatsInfo(projectId);
    const remote = this.getProjects().some(project => project.id === projectId && project.kind === 'ssh');
    return this.roleSeats(info?.effective, info, remote);
  }

  roleSeats(map, info, remote) {
    let folder;
    const seats = launchSeatMap(map, info?.catalog, info?.roles, remote ? undefined : (key, text) => {
      try {
        this.writeRendered(key, text);
        folder = this.renderedDir;
      } catch (error) { this.report(error); }
    }, remote);
    if (folder && seats[info.lead]) seats[info.lead].roleDir = folder;
    return seats;
  }

  leadAgent(projectId) { return this.seatsInfo(projectId)?.leadAgent ?? null; }

  // Model routing owns the lead's settings only in conductor mode.
  routingOwned(projectId) { return !!this.seatsInfo(projectId)?.conductor; }

  observeModels(family, rows) { this.modelCatalog.accept(family, rows); }

  trackModelRuntime(runtime, { family, local, runtimes }) {
    return trackModelRuntime(runtime, { local, runtimes, observe: rows => this.observeModels(family, rows) });
  }

  remoteCatalog(project) {
    if (project?.kind !== 'ssh') return null;
    if (!this.remoteCatalogs.has(project)) {
      const key = digest(JSON.stringify([project.id, project.ssh, project.path]));
      const probes = Object.fromEntries(sshCatalogAgents.map(id => [id, () => this.readRemoteModels(project.id, id)]));
      const catalog = new ModelCatalog({ dataDir: path.join(this.dataDir, 'routing', 'ssh', key), probes, now: this.now, report: this.report,
        changed: () => { if (this.getProjects().includes(project)) this.publish(); } });
      this.remoteCatalogs.set(project, catalog);
    }
    return this.remoteCatalogs.get(project);
  }

  async refreshSeats(projectId = null, terminalId = null, reason = 'manual') {
    const id = projectId ?? (terminalId && this.seatSession(terminalId)?.projectId);
    const project = this.getProjects().find(p => p.id === id);
    const remote = this.remoteCatalog(project);
    await Promise.all([this.modelCatalog.refresh(reason, { waitForBackground: false }), remote?.refresh(reason)]);
    const info = this.seatsInfo(projectId, terminalId, true);
    if (!info || remote) return info;
    const options = this.options, { seatDefaultModels: prior = {} } = options;
    const next = {}, moved = [];
    for (const [id, seat] of Object.entries(info.defaults)) {
      next[id] = seat.model;
      const { fallback, preferred } = adapterOfModel(seat.model).manifest.models;
      const firstRefresh = options.seatDefaultModels === undefined && preferred?.test(localModel(seat.model));
      const from = prior[id] || (firstRefresh ? fallback : seat.model);
      if (from !== seat.model) moved.push({ seat: id, from, to: seat.model });
    }
    if (JSON.stringify(prior) !== JSON.stringify(next)) {
      this.options = { ...options, seatDefaultModels: next };
      this.persistOptions();
    }
    return { ...info, ...(moved.length ? { defaultsMoved: moved } : {}) };
  }

  routingContext(project) {
    const entry = this.entry;
    if (!entry?.seats?.length) return null;
    const agents = this.getAgents(), installed = Object.fromEntries(agentIds().map(id => [id, !!agents[id]?.installed]));
    const remote = this.remoteCatalog(project);
    let rows = [...this.modelCatalog.rows(), ...this.getModels()], defaults;
    const serviceCatalog = modelSeats.catalog(installed, rows);
    const catalogAt = this.modelCatalog.timestamps(), catalogErrors = this.modelCatalog.errors();
    if (remote) {
      const observed = remote.rows(), errors = remote.errors(), timestamps = remote.timestamps();
      // Keep inherited seats until the first remote inventory supplies defaults of its own.
      if (sshCatalogAgents.every(agent => timestamps[agent] === null)) {
        defaults = modelSeats.defaultsFor(installed, serviceCatalog, roleIds(entry));
      }
      rows = rows.filter(row => !sshCatalogAgents.includes(agentOfModel(row?.resolvedModel || row?.model || row?.value || ''))).concat(observed);
      for (const agent of sshCatalogAgents) {
        installed[agent] = observed.some(row => row.family === agent && row.listed);
        catalogAt[agent] = timestamps[agent];
        if (errors[agent]) catalogErrors[agent] = errors[agent]; else delete catalogErrors[agent];
      }
    }
    const catalog = remote ? modelSeats.catalog(installed, rows) : serviceCatalog;
    defaults ??= modelSeats.defaultsFor(installed, catalog, roleIds(entry));
    const stored = this.options.routing || {};
    const restore = (raw, options) => {
      if (raw === undefined || raw === null) return null;
      try {
        const { config } = cleanConfig(raw, entry, catalog, { stored: true, ...options });
        return validateTeam(resolveTeam(entry, config, defaults), entry) ? null : config;
      } catch { return null; }
    };
    const template = restore(stored.template);
    return { entry, installed, catalog, serviceCatalog, catalogAt, catalogErrors, defaults, stored, restore,
      template: template ?? emptyConfig(), invalidTemplate: stored.template != null && !template };
  }

  routingSelection(context, project, review = false) {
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
    const accepted = trust?.config && trust.digest === file.digest ? restore(trust.config, { legacyCopies: file.legacyCopies }) : undefined;
    const { config, source, reason } = routingState(project, file, stored, this.routingSeen.has(project?.id), accepted);
    const active = source.layer === 'file' ? config : restore(config);
    if (config != null && !active) {
      source.layer = 'template';
      source.notice = 'invalid-local';
    }
    if (!active && context.invalidTemplate && !source.notice) source.notice = 'invalid-template';
    const usedSeats = project ? this.getUsedSeats(project).filter(id => movedToLibrary.has(id) && entry.library?.includes(id)) : [];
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
    const review = reviewFile(file, reason, next, previous, catalog, active);
    this.routingReviews.set(project.id, { entry, key, review });
    return structuredClone(review);
  }

  memorySeat(projectId = null) {
    const context = this.routingContext();
    if (!context) return null;
    const project = this.getProjects().find(item => item.id === projectId);
    const { config } = this.routingSelection(context, project, false);
    return resolveMemorySeat(config ?? context.template, context.catalog);
  }

  seatsInfo(projectId = null, terminalId = null, review = false) {
    const binding = terminalId ? this.seatSession(terminalId) : null;
    const project = this.getProjects().find(item => item.id === (projectId ?? binding?.projectId));
    const context = this.routingContext(project);
    if (!context) return null;
    const { entry, installed, catalog, defaults, template } = context, lead = entry.seats[0];
    const { config, source } = this.routingSelection(context, project, review);
    const activeConfig = config ?? template;
    const team = resolveTeam(entry, activeConfig, defaults), effective = team.effective;
    const services = { memory: resolveMemorySeat(activeConfig, context.serviceCatalog) };
    const snapshot = binding && (!projectId || binding.projectId === projectId) ? this.sessionSnapshot(binding.projectId, binding.sessionId) : null;
    const roles = team.team.map(item => item.row);
    const leadConfig = modelSeats.leadConfiguration(effective, lead, installed, catalog, project?.kind === 'ssh');
    const runningLead = snapshot?.seatsMap?.[lead];
    const agent = runningLead && agentOfModel(runningLead.model), remote = project?.kind === 'ssh';
    // A seat that moved to another CLI leaves this conversation on the model it runs, not on its CLI's default.
    const restartLead = agent && agent === leadConfig.leadAgent && leadForHost({ effective, installed, catalog, lead, leads: leadConfig.leads }, agent, remote);
    const applied = snapshot && binding.appliedRouting;
    const current = runningLead ? { ...(applied?.effective ?? effective), [lead]: restartLead || runningLead } : null;
    return { seats: team.seats, roles, shippedOrder: team.shippedOrder, lead, authors: team.authors, fresh: team.fresh,
      ...leadConfig, defaults, template, config, routing: source, conductor: !!activeConfig.conductor,
      effective, current, currentRoles: current ? applied?.roles ?? roles : null, services,
      catalog, installed, issues: modelSeats.seatIssues(effective, catalog, remote),
      catalogAt: context.catalogAt, catalogErrors: context.catalogErrors };
  }

  sessionRoles(projectId, sessionId) {
    const snapshot = this.sessionSnapshot(projectId, sessionId);
    if (snapshot && Object.hasOwn(snapshot, 'roles')) return structuredClone(snapshot.roles);
    return this.seatsInfo(projectId)?.roles.sort((a, b) => Number(b.enabled) - Number(a.enabled)) ?? null;
  }

  applyRoutingOptions(routing) {
    const old = this.options;
    this.options = { ...old, routing };
    const restore = () => {
      this.options = old;
      this.persistOptions();
    };
    if (!this.persistOptions()) { restore(); throw new Error('Routing options are unwritable.'); }
    return restore;
  }

  saveRoutingOptions(context, patch) {
    try { this.applyRoutingOptions({ ...context.stored, ...patch }); }
    catch { return routingFailure('file-unwritable'); }
    return this.routingChanged();
  }

  routingChanged(savedProjectId) {
    this.publish(savedProjectId);
    return { ok: true };
  }

  trustedPatch(stored, id, projectPath, digest, config) {
    const at = this.now();
    const local = { ...stored.local }; delete local[id];
    const trust = { ...stored.trust, [id]: { digest, config, at } };
    const trustByPath = recordPathTrust(stored.trustByPath, projectPath, digest, at);
    return { local, trust, ...(trustByPath && { trustByPath }) };
  }

  inheritPathTrust(context, project, file) {
    const routing = { ...context.stored, ...this.trustedPatch(context.stored, project.id, project.path, file.digest, file.config) };
    if (this.optionsReadable) {
      try { this.applyRoutingOptions(routing); context.stored = routing; }
      catch { /* Keep reads non-throwing; routingState still honors the matched path trust. */ }
    }
    return context.stored;
  }

  writeProjectRouting(context, project, config, base, savedByOwner = false) {
    const { entry, catalog, defaults, stored } = context, id = project.id;
    const result = writeRouting(project.path, config, base, [entry, catalog, defaults], (digest, cleaned) => (
      this.applyRoutingOptions({ ...stored, ...this.trustedPatch(stored, id, project.path, digest, cleaned) })
    ));
    if (!result.ok) return result;
    this.routingWatchers.get(project.path)?.accept(routingWatch(project.path).signature);
    return this.routingChanged(savedByOwner ? id : undefined);
  }

  acceptProjectRouting(context, project, { digest, config }) {
    const id = typeof project === 'string' ? project : project.id;
    const projectPath = typeof project === 'string'
      ? this.getProjects().find(item => item.id === id && item.kind !== 'ssh')?.path
      : project.kind !== 'ssh' ? project.path : null;
    return this.saveRoutingOptions(context, this.trustedPatch(context.stored, id, projectPath, digest, config));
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
      if (file.error) return false;
      const raw = Object.hasOwn(stored.local || {}, id) ? stored.local[id] : null, local = restore(raw);
      if (raw != null && !local) return false;
      const config = compactConfig(entry, local ?? template, defaults);
      if (file.digest === null) return this.writeProjectRouting(context, project, config, null).ok;
      // Compare in the parsed form used by the writer's trust record.
      const parsed = cleanConfig(config, entry, catalog, { stored: true, file: true });
      if (parsed.ignored.length || !isDeepStrictEqual(file.config, parsed.config)) return false;
      return this.acceptProjectRouting(context, project, file).ok;
    } catch (error) { this.report(error); return false; }
  }

  setRouting(scope, projectId, raw, base) {
    const project = this.getProjects().find(item => item.id === projectId);
    if (scope !== 'template' && (scope !== 'project' || !project)) throw new Error('Invalid routing scope or project.');
    const context = this.routingContext(scope === 'project' ? project : null);
    if (!context) return routingFailure('unknown-seat');
    const { entry, catalog, defaults, stored } = context;
    const current = scope === 'project' ? this.routingSelection(context, project) : null;
    if (current && project.kind !== 'ssh' && current.file.digest !== base) return routingFailure('file-changed');
    let config, team;
    try {
      ({ config } = cleanConfig(raw, entry, catalog, { remote: scope === 'project' && project.kind === 'ssh', serviceCatalog: context.serviceCatalog }));
      // The dialog omits library roles set to their shipped default (disabled).
      for (const id of current?.usedSeats ?? []) {
        const role = config.roles[id];
        if (role?.enabled === undefined) config.roles[id] = { ...role, enabled: false };
      }
      team = resolveTeam(entry, config, defaults);
      const invalid = validateTeam(team, entry);
      if (invalid) return invalid;
      config = compactConfig(entry, config, defaults);
    } catch (error) {
      const code = ['unknown-key', 'bad-format'].includes(error.code) ? 'invalid-role' : error.code || 'invalid-role';
      return routingFailure(code, error);
    }
    if (scope === 'template') return this.saveRoutingOptions(context, { template: config });
    if (project.kind === 'ssh') return this.saveRoutingOptions(context, { local: { ...stored.local, [project.id]: config } });
    return this.writeProjectRouting(context, project, config, base, true);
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
      const previous = Object.hasOwn(trust, projectId) ? trust[projectId] : {};
      return this.saveRoutingOptions(context, { trust: { ...trust, [projectId]: { ...previous, rejected: digest, at: this.now() } } });
    }
    return this.acceptProjectRouting(context, project, file);
  }

  renderedGuide(seats, map, leadAgent, remote, weights) {
    const entry = this.entry;
    const rendered = renderRoutingGuide(entry.text, { ...seats, map, leadAgent });
    let text = weights ? rendered.trimEnd() + '\n\n### Adopted routing weights\n\n' + weights + '\n' : rendered;
    if (remote) {
      const markers = seats.roles.filter(role => role.enabled && role.kind !== 'lead').map(role => {
        const card = roleDefinitionText(role);
        return roleCardMarker(roleCardKey(card), card);
      });
      text = text.trimEnd() + '\n\n' + markers.join('\n') + '\n';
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
    const file = path.join(this.renderedDir, key + '.md');
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('Invalid rendered routing guide.');
    if (stat?.size === Buffer.byteLength(text) && fs.readFileSync(file, 'utf8') === text) {
      const now = new Date(this.now());
      fs.utimesSync(file, now, now);
    } else {
      if (stat) fs.chmodSync(file, 0o600);
      writeFile(file, text);
    }
    try { fs.chmodSync(file, 0o444); } catch { /* A read-only mode is best effort. */ }
    return file;
  }

  launchSnapshot(remote, seats, agent, weights) {
    const leadAgent = agent || seats?.leadAgent;
    const lead = seats && leadForHost(seats, leadAgent, remote);
    const seatsMap = seats ? { ...seats.effective, ...(lead && { [seats.lead]: lead }) } : null;
    const agentSeats = this.roleSeats(seatsMap, seats, remote);
    const roles = seats?.roles.slice().sort((a, b) => Number(b.enabled) - Number(a.enabled)) ?? null;
    const guide = seats?.conductor && seatsMap ? this.renderedGuide(seats, seatsMap, leadAgent, remote, weights) : null;
    return { seatsMap, agentSeats, roles, guide, remote, configuredLead: seats?.leadAgent };
  }

  launch(project, remote = false, sessionId = null, { agent = null, started = false } = {}) {
    if (!remote && project.kind !== 'ssh') {
      this.seedProjectRouting(this.getProjects().find(item => item.id === project.id && item.path === project.path));
    }
    const seats = this.seatsInfo(project.id), conductor = seats?.conductor === true;
    const weights = conductor ? String(this.routingNote() || '').slice(0, 8192) : '';
    const key = JSON.stringify([project.id, remote, sessionId, agent, conductor, weights, seats?.effective, seats?.roles, seats?.catalog]);
    const frozen = this.sessionSnapshot(project.id, sessionId);
    const snapshot = frozen || this.launches.get(key) || this.launchSnapshot(remote, seats, agent, weights);
    const guide = !conductor ? null : snapshot.guide || this.launchSnapshot(remote, seats, agent, weights).guide;
    if (!frozen) this.launches.set(key, snapshot);
    if (sessionId && started) {
      if (!frozen) this.freezeLaunch(project.id, sessionId, snapshot);
      if (guide && !remote) this.sessionSnapshot(project.id, sessionId).files.add(guide.path);
    }
    return { conductor, seatsMap: snapshot.seatsMap, agentSeats: snapshot.agentSeats, roles: snapshot.roles,
      guide, note: launchNote({ conductor, remote, guidePath: guide?.path }) };
  }

  sessionKey(projectId, sessionId) {
    return JSON.stringify([canonical(this.dataDir), projectId, sessionId]);
  }

  freezeLaunch(projectId, sessionId, snapshot) {
    const roleDir = Object.values(snapshot.agentSeats ?? {}).find(seat => seat.roleDir)?.roleDir;
    const files = new Set(roleDir ? Object.values(snapshot.agentSeats).flatMap(seat => seat.card ? [path.join(roleDir, seat.card + '.md')] : []) : []);
    liveSessionSnapshots.set(this.sessionKey(projectId, sessionId), { ...structuredClone(snapshot), files });
  }

  endSession(projectId, sessionId) {
    if (!sessionId) return;
    liveSessionSnapshots.delete(this.sessionKey(projectId, sessionId));
    for (const key of this.launches.keys()) {
      const [project, , session] = JSON.parse(key);
      if (project === projectId && session === sessionId) this.launches.delete(key);
    }
  }

  // The enabled seats of a conductor project as one line, from the saved routing or from the map a session started with;
  // null in native mode, where no seats are told.
  seatTable(projectId, map = null) {
    const info = this.seatsInfo(projectId);
    if (!info?.conductor) return null;
    const seats = map ?? info.effective;
    return info.roles.filter(role => role.enabled !== false && seats?.[role.id]).map(role => {
      const seat = dispatchChoice(seats[role.id], info.catalog, info.routing.remote);
      const ultracode = allowsUltracode(seat.model, role.id === info.lead) && seat.ultracode;
      return `${role.name} (${role.id}): ${modelWords({ ...seat, ultracode })}`;
    }).join('; ') || null;
  }

  // Where the orchestrator seat went when it left the CLI a session runs: { target, remote }, or null on the same CLI.
  // The callers that pass no agent tell Claude terminals only.
  leadMove(projectId, agent) {
    const info = this.seatsInfo(projectId), project = this.getProjects().find(item => item.id === projectId);
    const owner = info?.leadAgent;
    if (!owner || owner === agent) return null;
    const seat = info.leads[owner], label = adapterOf(owner)?.manifest.label ?? owner;
    return { target: seat ? `${label} · ${seat.model}` : label, remote: project?.kind === 'ssh' };
  }

  // What a running conductor conversation is told after a routing change: the note and the table it now knows, or null.
  routingChange(projectId, sessionId, told, agent = 'claude', switching = true) {
    const table = this.seatTable(projectId);
    if (!table) return null;
    const started = this.sessionSnapshot(projectId, sessionId);
    if (started && !started.remote && !started.guide) {
      // The local mode notice follows this check and supplies the first guide for this conversation.
      if (started.notifiedSeats === undefined || started.notifiedSeats === table) return null;
      started.notifiedSeats = table;
    } else {
      const known = told !== undefined ? told : started?.guide ? this.seatTable(projectId, started.seatsMap) : null;
      if (known === table) return null;
    }
    const move = this.leadMove(projectId, agent);
    return { table, note: routingChangeNote(table, move && { ...move, switching }),
      ...(switching && move && !move.remote && { staying: routingChangeNote(table, { ...move, switching: false }) }) };
  }

  modeNote(project, sessionId, agent) {
    const remote = project.kind === 'ssh';
    const launch = this.launch(project, remote, sessionId, { agent, started: true });
    const started = this.sessionSnapshot(project.id, sessionId);
    if (!remote && started && !started.guide) started.notifiedSeats = launch.guide ? this.seatTable(project.id) : undefined;
    return modeNote(launch.conductor, remote ? null : launch.guide?.path, remote);
  }

  syncRoutingWatchers() {
    const roots = new Map(this.getProjects().filter(project => project.kind !== 'ssh').map(project => [project.path, project]));
    for (const [root, watcher] of this.routingWatchers) if (!roots.has(root)) {
      watcher.stop(); this.routingWatchers.delete(root);
    }
    for (const [root, project] of roots) if (!this.routingWatchers.has(root)) {
      this.seedProjectRouting(project);
      // Publishing a seed can synchronously re-enter this scan and install the watcher.
      if (this.routingWatchers.has(root)) continue;
      let signature = routingWatch(root).signature, timer;
      const watcher = watchRoutingRoot(root, state => {
        if (signature === state.signature) return;
        signature = state.signature;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (this.closed) return;
          try { this.routingChanged(); } catch (error) { this.report(error); }
        }, 300);
        timer.unref?.();
      });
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
    if (this.pruneProjects()) { this.launches.clear(); this.persistOptions(); }
  }

  close() {
    this.closed = true;
    for (const watcher of this.routingWatchers.values()) watcher.stop();
    this.routingWatchers.clear();
  }
}

function remoteGuide(guide) {
  if (!guide) return null;
  if (Buffer.byteLength(guide.text) > MAX_SSH_GUIDE_BYTES) throw new Error('Routing guide exceeds the SSH size limit.');
  return { key: digest(guide.text), text: guide.text };
}

module.exports = { RoutingStore, MAX_SSH_GUIDE_BYTES, remoteGuide, modelRow, probeCodex, probeClaude };
