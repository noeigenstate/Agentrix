const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const {
  MAX_BYTES, MAX_TRUST_BY_PATH, canonicalPath, lookupPathTrust, recordPathTrust, readRouting, writeRouting, routingState, reviewFile,
} = require('../electron/features/routing/project-routing.cjs');
const { resolveTeam, V1_DEFAULT_SEATS } = require('../electron/features/routing/team-roles.cjs');
const { roleIds } = require('../electron/features/routing/role-defaults.cjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');

const text = fs.readFileSync(path.join(__dirname, '../resources/routing/model-routing.md'), 'utf8');
const entry = { ...guideMetadata(text, 'model-routing'), text };
const installed = { claude: true, codex: true }, catalog = modelSeats.catalog(installed);
const context = [entry, catalog, modelSeats.defaultsFor(installed, catalog, roleIds(entry))];
const document = (roles = {}, operations = {}, version = 1) => ({ format: 'agentrix-routing', version, roles, operations });

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-project-routing-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, '.agentrix'), file = path.join(folder, 'routing.json');
  const write = bytes => { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(file, bytes); };
  const read = () => readRouting(root, ...context);
  return { root, folder, file, write, read };
}

test('canonical digests include ignored content and ignore LF, CRLF, and key order', t => {
  const { write, read } = fixture(t);
  const input = document({ future: { enabled: true }, designer: { enabled: true, fast: true } });
  write(JSON.stringify(input, null, 2)); const first = read();
  assert.deepEqual(first.ignored, ['roles.future', 'roles.designer.seat']);
  write(JSON.stringify({ operations: input.operations, roles: { designer: { fast: true, enabled: true }, future: { enabled: true } },
    version: 1, format: input.format }, null, 2).replace(/\n/g, '\r\n'));
  assert.equal(read().digest, first.digest);
  input.operations = { retired: { unrelated: true } };
  write(JSON.stringify(input));
  assert.notEqual(read().digest, first.digest);
  assert.deepEqual(read().config, first.config);
  input.roles.future.enabled = false;
  write(JSON.stringify(input)); assert.notEqual(read().digest, first.digest);
});

test('the conductor switch is kept only when on and survives a round trip', t => {
  const { write, read } = fixture(t);
  write(JSON.stringify({ ...document(), conductor: true }));
  assert.equal(read().config.conductor, true);
  write(JSON.stringify({ ...document(), conductor: false }));
  assert.equal(Object.hasOwn(read().config, 'conductor'), false);
});

test('a routing file review records the Ultracode change and rejects non-booleans', t => {
  const { write, read } = fixture(t);
  const orchestrator = { model: 'opus', effort: 'high', ultracode: true };
  write(JSON.stringify(document({ orchestrator })));
  const file = read(), empty = resolveTeam(entry, { roles: {} }, context[2]);
  const next = resolveTeam(entry, file.config, context[2]);
  const review = reviewFile(file, 'changed', next, empty, catalog);
  assert.deepEqual(review.changes, [{ role: 'orchestrator', field: 'ultracode', from: undefined, to: true }]);
  assert.equal(review.roleChanges[0].after.ultracode, true);
  write(JSON.stringify(document({ orchestrator: { ...orchestrator, ultracode: 1 } })));
  assert.equal(read().error.code, 'ultracode-not-allowed');
});

test('routing rejects unknown keys, prototype keys, newer versions, depth, invalid bytes and unsafe teams', t => {
  const { write, read } = fixture(t);
  for (const [contents, code] of [
    [JSON.stringify({ ...document(), version: 3 }), 'newer-version'],
    [JSON.stringify({ ...document(), version: 0 }), 'bad-format'],
    [JSON.stringify(document({ qa: { path: 'outside' } })), 'unknown-key'],
    ['{"format":"agentrix-routing","version":1,"roles":{"__proto__":{}},"operations":{}}', 'unknown-key'],
    [JSON.stringify(document({ qa: { enabled: { extra: { a: {} } } } })), 'too-deep'],
    [JSON.stringify({ ...document(), conductor: 'yes' }), 'bad-format'],
    [Buffer.from([0xc0, 0xaf]), 'bad-utf8'], ['{', 'bad-json'], [Buffer.alloc(MAX_BYTES + 1, 0x20), 'too-large'],
  ]) {
    write(contents);
    const result = read();
    assert.equal(result.error.code, code);
    assert.match(result.digest, /^[a-f0-9]{64}$/);
    assert.equal(result.config, undefined);
  }
});

test('routing rejects junctions and non-regular targets, preserving their contents', t => {
  const { root, folder, file, read } = fixture(t), other = path.join(root, 'elsewhere');
  fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'routing.json'), 'private');
  fs.symlinkSync(other, folder, 'junction');
  const linked = read();
  assert.equal(linked.error.code, 'link'); assert.equal(linked.raw, undefined);
  assert.equal(writeRouting(root, { roles: {} }, linked.digest, context, assert.fail).code, 'file-unwritable');
  assert.equal(fs.readFileSync(path.join(other, 'routing.json'), 'utf8'), 'private');
  fs.unlinkSync(folder);
  fs.mkdirSync(file, { recursive: true });
  assert.equal(read().error.code, 'not-file');
});

test('a project beneath a junction can read and save its own routing file', t => {
  const { root } = fixture(t), real = path.join(root, 'real'), link = path.join(root, 'linked');
  fs.mkdirSync(path.join(real, 'project'), { recursive: true });
  fs.symlinkSync(real, link, 'junction');
  const project = path.join(link, 'project'), config = { roles: { qa: { enabled: false } } };
  assert.equal(readRouting(project, ...context).digest, null);
  assert.deepEqual(writeRouting(project, config, null, context, () => () => {}), { ok: true });
  assert.deepEqual(readRouting(project, ...context).config, config);
});

test('routing accepts BOM and absent operations and rejects duplicate keys and unsafe file fields', t => {
  const { read, write } = fixture(t);
  write('\uFEFF{"format":"agentrix-routing","version":1,"roles":{}}');
  assert.deepEqual(read().config, { roles: {} });
  write('{"format":"agentrix-routing","version":1,"roles":{"qa":{"enabled":true,"en\\u0061bled":false}}}');
  assert.equal(read().error.code, 'bad-json');
  for (const roles of [
    { 'not a seat': {} }, { qa: { model: 'evil:', effort: 'high' } }, { qa: { model: 'evil://model', effort: 'high' } },
  ]) {
    write(JSON.stringify(document(roles)));
    assert.equal(read().error.code, 'bad-format');
  }
  for (const name of ['\uFF26rontend', '\u524D\u7AEF']) {
    write(JSON.stringify(document({ 'x-extra': { from: 'frontend', name, duty: 'Test' } })));
    assert.equal(read().error.code, 'role-text');
  }
  const unknown = Object.fromEntries(Array.from({ length: 20 }, (_, id) => ['future' + id, {}]));
  write(JSON.stringify(document({ qa: { model: 'sonnet', effort: 'unknown' }, ...unknown }, { lookup: { model: 'opus', effort: 'unknown' } })));
  assert.equal(Object.hasOwn(read().config, 'operations'), false);
  assert.deepEqual(read().config.roles.qa, { enabled: true, model: 'sonnet', effort: 'unknown' });
  assert.equal(read().ignored[0], 'roles.future0');
  assert.equal(read().ignored.length, 16);
});

function reviewChanges(roles, priorRoles = {}) {
  const config = { roles };
  const previous = resolveTeam(entry, { roles: priorRoles }, context[2]);
  const next = resolveTeam(entry, config, context[2]);
  return reviewFile({ config, ignored: [] }, 'changed', next, previous, catalog);
}

test('a lost depth or speed is sent as values, apart from entries that are ignored', t => {
  const { write, read } = fixture(t), ids = ['gpt-6.2-sol', 'gpt-6.1-sol'];
  const rows = modelSeats.catalog(installed, ids.map((model, index) => ({ model, efforts: ['low', 'high'], defaultEffort: 'low', serviceTiers: index ? [] : ['fast'] })));
  const seat = (model, effort, fast) => ({ enabled: true, model, effort, fast });
  write(JSON.stringify(document({ orchestrator: { model: ids[0], effort: 'max', fast: 'ultrafast' }, qa: seat(ids[1], 'high', true),
    designer: seat('gpt-4-gone', 'max', true), reviewer: seat(ids[0], 'max', false), future: {} }, {}, 2)));
  const file = read(), team = roles => resolveTeam(entry, { roles }, context[2]);
  const review = reviewFile(file, 'changed', team(file.config.roles), team({}), rows);
  assert.deepEqual(review.adjusted.toSorted((a, b) => a.role.localeCompare(b.role)), [
    { role: 'orchestrator', model: ids[0], fast: { from: 'ultrafast', to: true }, effort: { from: 'max', to: 'low' } },
    { role: 'qa', model: ids[1], fast: { from: true, to: false } },
  ], 'a model that is gone runs as chosen');
  assert.ok(review.flags.some(flag => flag.code === 'unlisted-model' && flag.role === 'designer'));
  assert.deepEqual(review.stopped, [{ role: 'reviewer', field: 'effort', value: 'max', model: ids[0], efforts: ['low', 'high'] }]);
  assert.deepEqual(review.ignored, ['roles.future']);
});

test('changing Developer omits unmentioned disabled inheritors from the routing diff', () => {
  const developer = { model: 'gpt-mini', effort: 'medium' };
  const review = reviewChanges({ developer });
  assert.deepEqual(new Set(review.changes.flatMap(change => change.role ? [change.role] : [])), new Set(['developer']));
  assert.deepEqual(review.roleChanges.map(change => change.role), ['developer']);
  const named = reviewChanges({ developer, frontend: { enabled: false } });
  assert.deepEqual(named.roleChanges.map(change => change.role), ['developer', 'frontend']);
});

test('the grouped routing diff carries status, source and full custom text once per role', () => {
  const old = { from: 'frontend', name: 'Mobile', duty: 'Build the app', outputs: 'Release brief' };
  const current = { ...old, name: 'Mobile lead', duty: 'Ship the next app', outputs: 'Release and test report' };
  const removed = { ...old, name: 'Legacy', duty: 'Maintain the previous app' };
  const review = reviewChanges(
    { qa: { enabled: false }, frontend: { enabled: true }, 'x-mobile': current, 'x-new': { ...old, name: 'New role' } },
    { qa: { enabled: true }, 'x-mobile': old, 'x-old': removed },
  );
  const byId = Object.fromEntries(review.roleChanges.map(change => [change.role, change]));
  assert.equal(Object.keys(byId).length, review.roleChanges.length);
  assert.equal(byId.frontend.source, 'library');
  assert.equal(byId.frontend.status, 'added');
  assert.equal(byId.qa.source, 'library');
  assert.equal(byId.qa.status, 'removed');
  assert.equal(byId.qa.after.enabled, false);
  assert.equal(byId['x-mobile'].source, 'custom');
  assert.equal(byId['x-mobile'].status, 'changed');
  assert.deepEqual(byId['x-mobile'].before.custom, { name: old.name, duty: old.duty, outputs: old.outputs });
  assert.deepEqual(byId['x-mobile'].after.custom, { name: current.name, duty: current.duty, outputs: current.outputs });
  assert.equal(byId['x-old'].status, 'removed');
  assert.equal(byId['x-old'].after, null);
  assert.equal(byId['x-new'].status, 'added');
  assert.equal(byId['x-new'].before, null);
  assert.equal(review.flags.find(flag => flag.code === 'custom-text' && flag.role === 'x-mobile').text, current.name);
});

test('save clears abandoned routing temporaries while keeping recent files', t => {
  const { root, folder, write, read } = fixture(t);
  write(JSON.stringify(document()));
  const abandoned = path.join(folder, '.routing-abandoned.tmp'), recent = path.join(folder, '.routing-recent.tmp');
  fs.writeFileSync(abandoned, 'old'); fs.writeFileSync(recent, 'recent');
  fs.utimesSync(abandoned, 100, 100);
  assert.deepEqual(writeRouting(root, { roles: {} }, read().digest, context, () => () => {}), { ok: true });
  assert.equal(fs.existsSync(abandoned), false);
  assert.equal(fs.existsSync(recent), true);
});

test('atomic writes record trust before rename and refuse to replace a stale base', t => {
  const { root, folder, read } = fixture(t), config = { roles: { qa: { enabled: false } } };
  let trust;
  const write = base => writeRouting(root, config, base, context, digest => {
    assert.equal(read().digest, base);
    trust = { digest, config };
    return () => { trust = undefined; };
  });
  assert.deepEqual(write(null), { ok: true });
  const current = read();
  assert.equal(current.digest, trust.digest);
  assert.match(current.raw, /\n  "version": 2,/);
  assert.ok(!current.raw.includes('\r'));
  assert.equal(write(null).code, 'file-changed');
  assert.deepEqual(fs.readdirSync(folder), ['routing.json']);
});

test('the writer keeps the chosen effort with or without a list and reports rejected settings before writing', t => {
  const { root, folder, read } = fixture(t);
  const model = 'gemini-4-neon', qa = { model, effort: 'adaptive' };
  const config = { roles: { qa } };
  const models = modelSeats.catalog({ ...installed, agy: true }, [{ model, efforts: ['high', 'adaptive'] }]);
  const withModel = [entry, models, context[2]];
  assert.deepEqual(writeRouting(root, config, null, withModel, () => () => {}), { ok: true });
  const saved = readRouting(root, ...withModel);
  assert.deepEqual(saved.config, config);
  assert.deepEqual(saved.ignored, []);
  assert.deepEqual([read().config, read().ignored], [config, []], 'a depth no list has named is kept');

  const rejected = { roles: { qa: { ...qa, model: 'bad model' } } };
  assert.equal(writeRouting(root, rejected, saved.digest, withModel, assert.fail).code, 'invalid-model');
  const oversized = { roles: { qa: { ...qa, effort: 'a'.repeat(MAX_BYTES) } } };
  assert.equal(writeRouting(root, oversized, saved.digest, withModel, assert.fail).code, 'too-large');
  assert.deepEqual(readRouting(root, ...withModel), saved);
  assert.deepEqual(fs.readdirSync(folder), ['routing.json']);
});

test('a competing write during trust persistence restores trust and leaves the competing file', t => {
  const { root, folder, write, read } = fixture(t), config = { roles: {} };
  const original = JSON.stringify(document({ qa: { enabled: false } }));
  const next = JSON.stringify(document({ qa: { fresh: false } }));
  write(original); let rollback = false;
  const result = writeRouting(root, config, read().digest, context, () => {
    write(next);
    return () => { rollback = true; };
  });
  assert.equal(result.code, 'file-changed');
  assert.equal(rollback, true);
  assert.equal(read().raw, next);
  assert.deepEqual(fs.readdirSync(folder), ['routing.json']);
});

test('trust states select exactly one fallback and reject unavailable invalid-file actions', t => {
  const { root, write, read } = fixture(t);
  const project = { id: 'p', path: root }, local = { roles: { qa: { enabled: false } } };
  const stored = { local: { p: local } };
  write(JSON.stringify(document())); const candidate = read();
  assert.equal(routingState(project, candidate, stored).source.state, 'pending');
  assert.equal(routingState(project, candidate, stored).config, local);
  stored.trust = { p: { digest: candidate.digest, config: candidate.config } };
  assert.equal(routingState(project, candidate, stored).source.state, 'trusted');
  const changedCleanedConfig = { ...candidate, config: local };
  assert.equal(routingState(project, changedCleanedConfig, stored).source.state, 'pending');
  write('{'); const invalid = read();
  assert.equal(routingState(project, invalid, stored).source.layer, 'accepted');
  assert.deepEqual(routingState(project, invalid, stored).source.actions, ['keep', 'overwrite']);
  stored.trust.p.rejected = invalid.digest;
  assert.equal(routingState(project, invalid, stored).source.state, 'rejected');
  assert.deepEqual(routingState(project, invalid, stored).source.actions, ['overwrite']);
  assert.equal(routingState(project, { digest: null }, { trust: stored.trust }).source.notice, 'file-deleted');
});

test('path trust matches unchanged files across new project IDs, rejects edits, and caps stored entries', t => {
  const { root, write, read } = fixture(t);
  const custom = document({ qa: { enabled: false }, architect: { model: 'haiku', effort: 'high' } });
  write(JSON.stringify(custom));
  const candidate = read();
  const trustByPath = recordPathTrust(undefined, root + path.sep, candidate.digest, 100);
  const reopened = { id: 'reopened-id', path: root };
  assert.deepEqual(lookupPathTrust({ trustByPath }, root), { digest: candidate.digest, acceptedAt: 100 });
  const trusted = routingState(reopened, candidate, { trust: {}, trustByPath });
  assert.deepEqual([trusted.source.state, trusted.source.layer, trusted.source.actions], ['trusted', 'file', []]);
  assert.deepEqual(trusted.config, candidate.config);

  write(JSON.stringify(document({ qa: { enabled: false }, architect: { model: 'sonnet', effort: 'high' } })));
  const modified = read();
  const pending = routingState(reopened, modified, { trust: {}, trustByPath });
  assert.deepEqual([pending.source.state, pending.source.layer, pending.reason], ['pending', 'template', 'changed']);
  assert.deepEqual(pending.source.actions, ['apply', 'keep', 'overwrite']);

  write('{');
  const invalid = read();
  assert.equal(routingState(reopened, invalid, { trust: {}, trustByPath }).source.state, 'invalid');

  let bounded = { bad: null, empty: { digest: '' } };
  for (let index = 0; index < MAX_TRUST_BY_PATH + 4; index++) {
    bounded = recordPathTrust(bounded, path.join(root, `project-${index}`), `digest-${index}`, index + 1);
  }
  assert.equal(Object.keys(bounded).length, MAX_TRUST_BY_PATH);
  assert.equal(Object.hasOwn(bounded, canonicalPath(path.join(root, 'project-0'))), false);
  assert.equal(Object.hasOwn(bounded, canonicalPath(path.join(root, 'project-3'))), false);
  assert.deepEqual(bounded[canonicalPath(path.join(root, `project-${MAX_TRUST_BY_PATH + 3}`))], {
    digest: `digest-${MAX_TRUST_BY_PATH + 3}`, acceptedAt: MAX_TRUST_BY_PATH + 4,
  });
});

test('a routing file naming the retired memory model seat reads as if the block were absent, whatever the block holds', t => {
  const { write, read } = fixture(t);
  const roles = { designer: { enabled: false } };
  write(JSON.stringify(document(roles)));
  const plain = read();
  const memory = { model: 'gpt-6.2-sol', effort: 'low', fast: false, fallbacks: [{ model: 'gemini-4-neon', effort: 'low' }, { model: 'opus', effort: 'low' }] };
  for (const services of [{ memory }, { memory: { enabled: false } }, {}, { memory: 'off', other: [1, 2] }, null, 'none']) {
    write(JSON.stringify({ ...document(roles), services }));
    const file = read();
    assert.equal(file.error, undefined, JSON.stringify(services));
    assert.deepEqual(file.ignored, plain.ignored);
    assert.deepEqual(file.config, plain.config);
    assert.equal(Object.hasOwn(file.config, 'services'), false);
    assert.notEqual(file.digest, plain.digest, 'the digest still covers the whole file');
    const team = resolveTeam(entry, file.config, context[2]);
    const review = reviewFile(file, 'changed', team, resolveTeam(entry, { roles: {} }, context[2]), catalog);
    assert.equal(Object.hasOwn(review, 'serviceChanges'), false);
    assert.doesNotMatch(JSON.stringify(review), /services|memory/);
  }
});

test('version 1 files expand configured teams in memory without touching disk, while version 2 files stay exact', t => {
  const { file, write, read } = fixture(t);
  const emptyV1 = JSON.stringify({ format: 'agentrix-routing', version: 1, roles: {} }, null, 2) + '\n';
  write(emptyV1);
  assert.deepEqual(read().config, { roles: {} });
  assert.equal(fs.readFileSync(file, 'utf8'), emptyV1);

  const leadOnlyV1 = JSON.stringify({ format: 'agentrix-routing', version: 1, roles: { orchestrator: { model: 'sonnet', effort: 'high' } } }, null, 2) + '\n';
  write(leadOnlyV1);
  assert.deepEqual(resolveTeam(entry, read().config, context[2]).seats, ['orchestrator']);

  const conductorV1 = JSON.stringify({ format: 'agentrix-routing', version: 1, conductor: true, roles: {} }, null, 2) + '\n';
  write(conductorV1);
  const expanded = read();
  assert.equal(expanded.config.conductor, true);
  assert.deepEqual(resolveTeam(entry, expanded.config, context[2]).seats, ['orchestrator', ...V1_DEFAULT_SEATS]);
  assert.equal(fs.readFileSync(file, 'utf8'), conductorV1, 'reading v1 never rewrites the file');

  const conductorV2 = JSON.stringify({ format: 'agentrix-routing', version: 2, conductor: true, roles: {} }, null, 2) + '\n';
  write(conductorV2);
  const solo = read();
  assert.equal(solo.config.conductor, true);
  assert.deepEqual(solo.config.roles, {});
  assert.deepEqual(resolveTeam(entry, solo.config, context[2]).seats, ['orchestrator']);
});
