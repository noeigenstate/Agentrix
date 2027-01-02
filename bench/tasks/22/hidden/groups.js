import assert from 'node:assert/strict';
import { play, refused, same, service } from './kit.js';
import { createGroups as createModel } from './models/groups.js';

const point = service('groups', 'createGroups');
const is = (name, value, op = 'is') => ({ name, op, value });
const names = (list) => list.map((labels) => labels.name ?? '-').join('+');
const lines = ({ sends }) => sends.map(({ at, reason, group, firing, resolved }) => `${at} ${reason} [${Object.values(group)}] ${names(firing)} / ${names(resolved)}`);
const teller = (groups, status) => (at, labels, more = {}) => lines(groups.alert({ at, labels, status, ...more }));

const NAMES = ['cpu', 'disk', 'dig'], SITES = ['n', 'm'];
const labels = (r) => ({ name: r.pick(NAMES), ...(r.chance(0.7) && { site: r.pick(SITES) }), ...(r.chance(0.3) && { rack: r.pick(['1', '2']) }) });
const matcher = (r) => r.pick([is('name', r.pick(NAMES)), is('name', 'di', 'starts'), is('site', r.pick([...SITES, ''])), is('site', 'n', 'not'), is('rack', '', 'not')]);
const CALLS = {
  alert: (r, at) => {
    const status = r.pick(['firing', 'firing', 'resolved']);
    return { at, labels: labels(r), status, ...(status === 'firing' && r.chance(0.4) && { ttl: r.pick([10, 20, 30, 60]) }) };
  },
  silence: (r, at) => { const start = Math.max(0, at + r.pick([-10, 0, 0, 10, 20])); return { at, matchers: r.times(r.int(1, 2), () => matcher(r)), start,
    end: Math.max(at, start) + r.pick([10, 30, 60]) }; },
  unsilence: (r, at) => ({ at, id: `S${r.int(1, 8)}` }),
  tick: (r, at) => ({ at }),
};
const ASKS = {
  groups: () => ({}),
  alerts: (r) => (r.chance(0.5) ? { matchers: [matcher(r)] } : {}),
  silences: (r) => (r.chance(0.5) ? { state: r.pick(['waiting', 'active', 'over']) } : {}),
  explain: (r) => ({ labels: labels(r) }),
  sends: (r) => ({ after: r.int(0, 6) }),
};
const options = (r, more = {}) => ({ by: r.pick([['site'], ['site', 'rack'], ['rack', 'name'], []]), wait: r.pick([0, 10, 30]), interval: r.pick([10, 20, 30]),
  repeat: r.pick([20, 50, 100]), ...more });
function story(r, weights, asks) {
  const calls = [];
  for (let at = 0, nth = 0; nth < 40; nth += 1) {
    const name = r.weighed(weights);
    at += r.pick([0, 0, 5, 10, 10, 20, 50]);
    calls.push([name, CALLS[name](r, at)], ...(nth % 4 ? [] : asks.map((ask) => [ask, ASKS[ask](r)])));
  }
  return calls;
}
// The docs leave open what `until` of an alert that is over says, null or the moment it ended.
const see = (answer) => (Array.isArray(answer) ? answer.map((one) => (one?.status === 'resolved' ? { ...one, until: null } : one)) : answer);
const compared = (create, chosen, calls, note, more) => play(create(chosen), createModel(chosen), calls, note, { see, ...more });

point('[5.1, 5.2, 5.4, 5.5, 5.6] which alerts make a group, when it is looked at, and whether what goes out is new, a change or a repeat', ({ create, stories }) => {
  const groups = create({ by: ['site', 'team'], wait: 30, interval: 60, repeat: 120 }), fire = teller(groups, 'firing'), end = teller(groups, 'resolved');
  const disk = { name: 'disk', site: 'n' };
  for (const one of [{ ...disk, zone: '1' }, disk, { site: 'n', level: '9' }, { name: 'cpu', site: 'n', team: 'x' }, { name: 'lost' }]) fire(0, one);
  const [first, second] = groups.tick({ at: 30 }).sends;
  same([first.group, second.seq, second.group, second.firing], [{ site: '', team: '' }, 2, { site: 'n', team: '' }, [{ site: 'n', level: '9' }, disk, { ...disk, zone: '1' }]]);
  fire(40, { site: 'n', name: 'disk' });
  assert.deepEqual(groups.groups().map(({ firing, nextCheck, lastSent }) => [firing, nextCheck, lastSent]), [[1, 90, 30], [3, 90, 30], [1, 90, 30]]);
  assert.deepEqual(fire(100, { name: 'new', site: 'n' }), []);
  assert.deepEqual(lines(groups.tick({ at: 160 })), ['150 repeat [,] lost / ', '150 change [n,] -+disk+disk+new / ', '150 repeat [n,x] cpu / ']);
  end(160, { level: '9', site: 'n' });
  end(161, { name: 'nobody' });
  assert.deepEqual(lines(groups.tick({ at: 340 })),
    ['210 change [n,] disk+disk+new / -', '270 repeat [,] lost / ', '270 repeat [n,x] cpu / ', '330 repeat [n,] disk+disk+new / ']);
  fire(341, { name: 'brief', site: 'z' });
  end(342, { name: 'brief', site: 'z' });
  assert.deepEqual([groups.groups().length, groups.tick({ at: 371 }).sends, groups.groups().length], [4, [], 3]);
  stories((r, note) => compared(create, options(r), story(r, { alert: 5, tick: 1 }, ['groups', 'alerts', 'sends']), note));
});

point('[5.3, 5.5, 5.6, 5.10] an alert that ends by itself does so before the check of that moment, and one that comes back was told already', ({ create, stories }) => {
  const chosen = { by: ['site'], wait: 10, interval: 50, repeat: 1000 }, groups = create(chosen), fire = teller(groups, 'firing'), end = teller(groups, 'resolved');
  const disk = { name: 'disk', site: 'n' }, show = () => groups.alerts().map(({ status, since, until, told }) => `${status} ${since} ${until} ${told}`);
  fire(0, disk, { ttl: 10 });
  assert.deepEqual([groups.tick({ at: 10 }).sends, groups.groups(), show()], [[], [], []]);
  fire(20, disk, { ttl: 100 });
  assert.deepEqual([fire(60, disk), show()], [['30 new [n] disk / '], ['firing 20 null true']]);
  fire(70, disk, { ttl: 5 });
  groups.tick({ at: 76 });
  assert.match(show()[0], /^resolved 75 .* true$/);
  assert.deepEqual([lines(groups.tick({ at: 99 })), groups.groups()], [['80 change [n]  / disk'], []]);
  fire(100, disk);
  end(120, disk);
  fire(130, disk);
  assert.deepEqual([lines(groups.tick({ at: 200 })), show()], [[], ['firing 130 null true']]);
  assert.deepEqual(lines({ sends: groups.sends({ after: 2 }) }), ['110 new [n] disk / ']);
  end(205, disk);
  fire(206, { ...disk, name: 'cpu' });
  assert.deepEqual(lines(groups.tick({ at: 210 })), ['210 change [n] cpu / disk']);
  const quick = create({ ...chosen, wait: 0 }), now = teller(quick, 'firing');
  assert.deepEqual([now(5, disk), now(5, { ...disk, name: 'cpu' }), lines(quick.tick({ at: 55 }))], [['5 new [n] disk / '], [], ['55 change [n] cpu+disk / ']]);
  refused('INVALID', () => quick.alert({ at: 60, labels: disk, status: 'resolved', ttl: 5 }), () => quick.alert({ at: 60, labels: {}, status: 'firing' }),
    () => quick.alert({ at: 60, labels: { name: '' }, status: 'firing' }), () => create({ ...chosen, by: ['site', 'site'] }), () => create({ ...chosen, interval: 0 }));
  stories((r, note) => compared(create, options(r), story(r, { alert: 6, tick: 1 }, ['groups', 'alerts']), note, { wrecking: true }));
});

point('[1.3, 1.6, 5.6, 5.7, 5.9, 5.11] a silence holds back what it fits, lets go without making news, and can be ended early', ({ create, stories }) => {
  const groups = create({ by: [], wait: 0, interval: 10, repeat: 50 }), fire = teller(groups, 'firing');
  const hush = (at, start, end, ...matchers) => groups.silence({ at, matchers, start, end }).id;
  assert.deepEqual(fire(0, { name: 'disk' }), ['0 new [] disk / ']);
  assert.equal(hush(5, 5, 35, is('name', 'di', 'starts'), is('constructor', ''), is('rack', '1', 'not')), 'S1');
  fire(6, { name: 'dig' });
  groups.alert({ at: 12, labels: { name: 'disk' }, status: 'resolved' });
  assert.deepEqual(groups.alerts().map(({ silencedBy }) => silencedBy), [['S1'], ['S1']]);
  assert.deepEqual(lines(groups.tick({ at: 40 })), ['40 change [] dig / ']);
  hush(41, 41, 55, is('name', 'dig'));
  assert.deepEqual(lines(groups.tick({ at: 95 })), ['90 repeat [] dig / ']);
  refused('STATE', () => groups.unsilence({ at: 99, id: 'S2' }));
  refused('NOT_FOUND', () => groups.unsilence({ at: 500, id: 'S3' }));
  hush(100, 150, 300, is('name', 'dig'));
  assert.deepEqual(groups.silences({ state: 'waiting' }).map(({ id }) => id), ['S3']);
  groups.unsilence({ at: 150, id: 'S3' });
  assert.equal(hush(160, 100, 300, is('name', 'dig')), 'S4');
  groups.unsilence({ at: 170, id: 'S4' });
  assert.deepEqual(groups.silences().map(({ id, start, end, state }) => `${id} ${start}-${end} ${state}`), ['S1 5-35 over', 'S2 41-55 over', 'S4 100-170 over']);
  refused('INVALID', () => groups.unsilence({ at: 180, id: 'S0' }), () => hush(180, 100, 180, is('name', 'x')), () => hush(180, 200, 200, is('name', 'x')), () => hush(180, 180, 200));
  refused('LATE', () => groups.unsilence({ at: 169, id: 'S9' }));
  stories((r, note) => compared(create, options(r), story(r, { alert: 5, silence: 2, unsilence: 1, tick: 1 }, ['alerts', 'silences', 'sends']), note));
});

point('[5.1, 5.7, 5.8, 5.9] an alert holds back those it explains in any group, even when held back itself, but never itself', ({ create, stories }) => {
  const inhibit = [{ source: [is('sev', 'high')], target: [is('name', '', 'not')], equal: ['site', 'rack'] }];
  const groups = create({ by: ['name'], wait: 10, interval: 10, repeat: 1000, inhibit }), fire = teller(groups, 'firing'), end = teller(groups, 'resolved');
  const p = { name: 'p', site: 'n', sev: 'high' }, q = { ...p, name: 'q' }, held = { name: 'r', site: 'n' }, other = { name: 't', site: 'm' };
  for (const one of [p, held, other, { ...held, name: 'u', rack: '1' }]) fire(0, one);
  assert.deepEqual(lines(groups.tick({ at: 10 })), ['10 new [p] p / ', '10 new [t] t / ', '10 new [u] u / ']);
  fire(11, q);
  groups.silence({ at: 11, matchers: [is('name', 'p')], start: 0, end: 12 });
  same([p, held, other].map((one) => groups.explain({ labels: one })), [
    { group: { name: 'p' }, known: true, silencedBy: ['S1'], inhibitedBy: [q] }, { group: { name: 'r' }, known: true, silencedBy: [], inhibitedBy: [p, q] },
    { group: { name: 't' }, known: true, silencedBy: [], inhibitedBy: [] },
  ]);
  same(groups.explain({ labels: { site: 'n', age: '4' } }), { group: { name: '' }, known: false, silencedBy: [], inhibitedBy: [] });
  end(12, p);
  end(13, q);
  assert.deepEqual(lines(groups.tick({ at: 30 })), ['20 change [p]  / p', '20 new [r] r / ']);
  assert.deepEqual(groups.groups().map(({ group }) => group.name), ['r', 't', 'u']);
  const rule = (r) => ({ source: [matcher(r)], target: [matcher(r)], equal: r.some(['site', 'rack'], 0, 2) });
  stories((r, note) => compared(create, options(r, { inhibit: r.times(r.int(1, 2), () => rule(r)) }), story(r, { alert: 7, silence: 1, tick: 1 }, ['alerts', 'explain', 'sends']), note));
});
