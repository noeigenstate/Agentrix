import assert from 'node:assert/strict';
import { play, refusal, refused, same, service } from './kit.js';
import { createHealth as createModel } from './models/health.js';

const point = service('health', 'createHealth');
// need('a b?') is a hard need of a and a soft one of b.
const need = (text) => text.split(' ').map((one) => ({ id: one.replace('?', ''), hard: !one.endsWith('?') }));
const pool = (least, ...ids) => ({ ids, least });
const node = (health, id, needs = '', ...pools) => health.setNode({ id, ...(needs && { needs: need(needs) }), ...(pools.length && { pools }) });
const lines = ({ changes }) => changes.map(({ id, from, to }) => `${id} ${from} ${to}`);
const states = (health) => Object.fromEntries(health.board().map(({ id, status }) => [id, status]));

const IDS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'], STATES = ['ok', 'lost', 'warn', 'down'];
// Mostly earlier ids need later ones, so that circles stay rare; changes may turn that round.
function relations(r, id, loose) {
  const others = IDS.filter((one) => (loose ? one !== id : one > id));
  if (!others.length) return { id };
  const pools = r.times(r.int(0, 2), () => { const ids = r.some(others, 1, 4); return { ids, least: r.int(1, ids.length) }; });
  return { id, needs: r.some(others, 0, 2).map((one) => ({ id: one, hard: r.chance(0.6) })), ...(pools.length && { pools }) };
}
const CALLS = {
  setNode: (r) => relations(r, r.pick(IDS), r.chance(0.4)),
  removeNode: (r) => ({ id: r.pick(IDS) }),
  report: (r) => ({ id: r.pick(IDS), status: r.pick(STATES), ...(r.chance(0.3) && { note: 'seen' }) }),
  pin: (r) => ({ id: r.pick(IDS), status: r.pick([null, null, ...STATES]) }),
};
const ASKS = {
  look: (r) => ({ id: r.pick(IDS) }),
  board: (r) => (r.chance(0.3) ? { status: r.pick(STATES) } : {}),
  why: (r) => ({ id: r.pick(IDS.slice(0, 4)), cause: r.pick(IDS) }),
  whatIf: (r) => ({ reports: r.some(IDS, 1, 3).map((id) => ({ id, status: r.pick(STATES) })) }),
  critical: (r) => ({ id: r.pick(IDS) }),
  levels: () => ({}),
  changes: (r) => ({ after: r.int(0, 20), ...(r.chance(0.5) && { id: r.pick(IDS) }) }),
  // The docs leave open whether the changes of a node that is gone may still be asked for by its id.
  log: (r) => ({ after: r.int(0, 20) }),
};
function story(r, weights, asks) {
  const calls = [...IDS].reverse().map((id) => ['setNode', relations(r, id, false)]);
  for (let round = 0; round < 15; round += 1) {
    calls.push(...r.times(2, () => r.weighed(weights)).map((name) => [name, CALLS[name](r)]), ...asks.flatMap((name) => r.times(2, () => [name === 'log' ? 'changes' : name, ASKS[name](r)])));
  }
  return calls;
}

point('[8.1, 8.2, 8.3, 8.4, 8.10] a state travels through needs and pools, and the changes stand level by level', ({ create, stories }) => {
  const health = create();
  for (const id of ['m1', 'm2', 'm3', 'z']) node(health, id);
  node(health, 'two', '', pool(2, 'm1', 'm2', 'm3'));
  node(health, 'all', 'z?', pool(3, 'm1', 'm2', 'm3'));
  node(health, 'app', 'two all?');
  const report = (id, status) => lines(health.report({ id, status }));
  assert.deepEqual([report('m1', 'warn'), report('m2', 'lost')], [['m1 ok warn', 'all ok warn', 'two ok warn', 'app ok warn'], ['m2 ok lost', 'all warn lost']]);
  assert.deepEqual([report('m1', 'down'), report('m3', 'warn')], [['m1 warn down', 'all lost down', 'two warn lost'], ['m3 ok warn']]);
  assert.deepEqual([report('m2', 'down'), report('m2', 'down')], [['m2 lost down', 'two lost down', 'app warn down'], []]);
  for (const id of ['m1', 'm2', 'm3']) report(id, 'ok');
  assert.deepEqual([report('z', 'warn'), report('z', 'down'), report('z', 'lost')], [['z ok warn'], ['z warn down', 'all ok warn'], ['z down lost', 'all warn ok']]);
  assert.deepEqual(lines(health.pin({ id: 'all', status: 'down' })), ['all ok down', 'app ok warn']);
  health.report({ id: 'all', status: 'lost', note: 'gone' });
  node(health, 'all', 'm1');
  const { own, note, pinned, status } = health.look({ id: 'all' });
  assert.deepEqual([own, note, pinned, status], ['lost', 'gone', 'down', 'down']);
  const done = health.pin({ id: 'all', status: null });
  same(done.changes, [{ seq: health.changes().length - 1, id: 'all', from: 'down', to: 'lost', because: 'all' }, { seq: health.changes().length, id: 'app', from: 'warn', to: 'ok', because: 'all' }]);
  assert.deepEqual(health.board().slice(0, 2), [{ id: 'all', status: 'lost' }, { id: 'z', status: 'lost' }]);
  stories((r, note2) => play(create(), createModel(), story(r, { report: 5, pin: 1, setNode: 1 }, ['board', 'changes']), note2));
});

point('[8.5, 8.6, 8.7] what is to blame for a bad state, and the shortest way down to it', ({ create, stories }) => {
  const health = create(), causes = (id) => health.look({ id }).causes.join(' '), why = (id, cause) => health.why({ id, cause }).path.join(' ');
  for (const id of ['disk', 'net', 'x']) node(health, id);
  node(health, 'b', 'disk');
  node(health, 'c', 'disk');
  node(health, 'a', 'c x');
  node(health, 'top', 'a b c net?', pool(1, 'net', 'x'));
  health.report({ id: 'disk', status: 'down' });
  health.report({ id: 'x', status: 'warn' });
  assert.deepEqual([causes('top'), causes('x'), causes('net'), why('top', 'disk'), why('a', 'disk'), why('x', 'x')], ['disk', 'x', '', 'top b disk', 'a c disk', 'x']);
  refused('STATE', () => why('top', 'x'), () => why('net', 'net'));
  refused('NOT_FOUND', () => why('top', 'none'), () => why('none', 'x'));
  health.report({ id: 'net', status: 'down' });
  health.report({ id: 'x', status: 'down' });
  assert.deepEqual([causes('top'), why('top', 'net'), why('top', 'x')], ['disk net x', 'top net', 'top x']);
  health.pin({ id: 'a', status: 'down' });
  health.report({ id: 'b', status: 'down' });
  assert.deepEqual([causes('a'), causes('top'), why('top', 'disk')], ['a', 'a b disk net x', 'top b disk']);
  for (const id of ['disk', 'x', 'b']) health.report({ id, status: 'ok' });
  health.pin({ id: 'a', status: null });
  assert.deepEqual([states(health).top, causes('top'), why('top', 'net')], ['warn', 'net', 'top net']);
  health.report({ id: 'top', status: 'warn' });
  assert.deepEqual(causes('top'), 'net top');
  stories((r, note) => play(create(), createModel(), story(r, { report: 6, pin: 1, setNode: 1 }, ['look', 'why', 'why', 'why']), note));
});

point('[1.3, 1.5, 8.1, 8.8, 8.9, 8.11] no node needs itself by any way round, none goes while needed, and the order to start in', ({ create, stories }) => {
  const health = create();
  for (const id of ['d', 'c']) node(health, id);
  node(health, 'b2', 'd?');
  node(health, 'b1', '', pool(1, 'd', 'c'));
  node(health, 'a', 'b2 b1');
  node(health, 'top', 'a c');
  assert.deepEqual(health.levels(), [['c', 'd'], ['b1', 'b2'], ['a'], ['top']]);
  const loop = refusal(() => node(health, 'd', 'top b1?', pool(1, 'a')));
  assert.deepEqual([loop.code, loop.path], ['LOOP', ['d', 'b1', 'd']]);
  assert.deepEqual(refusal(() => node(health, 'd', 'top', pool(1, 'a'))).path, ['d', 'a', 'b1', 'd']);
  refused('NOT_FOUND', () => node(health, 'd', 'top none'), () => node(health, 'new', '', pool(1, 'new2')), () => health.removeNode({ id: 'none' }));
  refused('INVALID', () => node(health, 'd', 'd'), () => node(health, 'd', '', pool(1, 'c', 'd')), () => node(health, 'd', 'c c?'), () => node(health, 'd', '', pool(3, 'a', 'c')),
    () => health.report({ id: 'd', status: null }), () => health.setNode({ id: 'd', needs: [{ id: 'c' }] }));
  const busy = refusal(() => health.removeNode({ id: 'c' }));
  assert.deepEqual([busy.code, busy.users, health.look({ id: 'd' }).users], ['STATE', ['b1', 'top'], ['b1', 'b2']]);
  const { length } = health.changes();
  assert.deepEqual(node(health, 'top', 'a'), { changes: [] });
  health.report({ id: 'b1', status: 'down' });
  same(health.setNode({ id: 'top' }).changes, [{ seq: length + 4, id: 'top', from: 'down', to: 'ok', because: 'top' }]);
  assert.deepEqual([lines(health.removeNode({ id: 'top' })), health.levels().length], [['top ok null'], 3]);
  assert.deepEqual([lines(node(health, 'top', 'b1?')), health.look({ id: 'top' }).own], [['top null warn'], 'ok']);
  stories((r, note) => play(create(), createModel(), story(r, { setNode: 5, removeNode: 3, report: 2 }, ['levels', 'look', 'log']), note));
});

point('[1.8, 8.4, 8.12, 8.13] what would happen if, and what alone would bring a node down, without touching anything', ({ create, stories }) => {
  const health = create(), what = (...reports) => lines(health.whatIf({ reports: reports.map(([id, status]) => ({ id, status })) }));
  for (const id of ['m1', 'm2', 'm3']) node(health, id);
  node(health, 'two', '', pool(2, 'm1', 'm2'));
  node(health, 'one', '', pool(1, 'm1', 'm2'), pool(1, 'm3'));
  node(health, 'app', 'one two?');
  const critical = () => ['app', 'one', 'two'].map((id) => health.critical({ id }).join(' '));
  assert.deepEqual(critical(), ['app m3 one', 'm3 one', 'm1 m2 two']);
  health.report({ id: 'm1', status: 'down' });
  health.pin({ id: 'one', status: 'warn' });
  const { length } = health.changes();
  assert.deepEqual(what(['m2', 'lost']), ['m2 ok lost']);
  assert.deepEqual(what(['m1', 'ok'], ['one', 'down']), ['m1 down ok', 'two down ok']);
  health.pin({ id: 'one', status: null });
  assert.deepEqual([what(['m2', 'lost']), what(['m2', 'down'])], [['m2 ok lost', 'one warn lost'], ['app warn down', 'm2 ok down', 'one warn down']]);
  assert.deepEqual([what(['m1', 'ok']), what(['m1', 'down'])], [['app warn ok', 'm1 down ok', 'one warn ok', 'two down ok'], []]);
  assert.deepEqual([critical(), health.changes().length], [['app m3 one', 'm3 one', 'm1 m2 two'], length]);
  refused('NOT_FOUND', () => what(['m1', 'ok'], ['none', 'ok']), () => health.critical({ id: 'none' }));
  refused('INVALID', () => what(), () => what(['m1', 'ok'], ['m1', 'down']));
  stories((r, note) => play(create(), createModel(), story(r, { report: 4, pin: 2, setNode: 1 }, ['whatIf', 'critical', 'look', 'changes']), note, { wrecking: true }));
});
