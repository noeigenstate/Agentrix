// One long weekend: a Friday at the office, two days along the coast without a connection, and the Monday on which
// everybody syncs at once and goes through the readings together.
import { openHub } from '../src/hub/hub.js';
import { openNotebook } from '../src/notebook/notebook.js';
import { createRandom } from '../src/util/prng.js';
import { createHubMachine, createTablet } from './machines.js';
import { createNetwork } from './network.js';
import { createOracle } from './oracle.js';
import { createPeople } from './people.js';
import { createScheduler } from './scheduler.js';
import { createTrace } from './trace.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const FRIDAY = Date.UTC(2026, 2, 6, 12);
const LIMITS = { maxOps: 30, maxBytes: 3600, pageSize: 15, attempts: 3, retryMs: 500, sessionMs: 12 * HOUR };
const SEGMENT_OPS = 16;
const LINES = {
  office: { up: true, lostRequests: 0.04, lostAnswers: 0.04, latency: [40, 900] },
  road: { up: true, lostRequests: 0.15, lostAnswers: 0.35, latency: [300, 4000] },
  final: { up: true, lostRequests: 0, lostAnswers: 0, latency: [40, 200] },
};

function createWorld(seed, { openHub: hubOf = openHub, openNotebook: notebookOf = openNotebook } = {}) {
  const random = createRandom(seed), scheduler = createScheduler(FRIDAY);
  const trace = createTrace({ now: scheduler.now });
  const oracle = createOracle();
  const people = createPeople({ random, oracle, now: scheduler.now });
  const ids = ['n01', 'n02', 'n03', 'n04', 'n05'].slice(0, random.int(3, 5));
  // A hub remembers who is enrolled; enrolling again after a start does nothing new.
  const office = createHubMachine({ openHub: hubOf, scheduler, limits: LIMITS, segmentOps: SEGMENT_OPS, trace });
  const network = createNetwork({ scheduler, random, hub: office, report: (id, event) => trace.for(id)(event) });
  const tablet = id => {
    office.hub().enrol(id);
    return createTablet({ id, openNotebook: notebookOf, network, scheduler, random, limits: LIMITS, trace, onStart: people.settleDoubt });
  };
  return { random, scheduler, trace, oracle, people, office, tablet, tablets: ids.map(tablet) };
}

const between = (random, from, to) => random.int(from, to);

function planFriday({ random, scheduler, people, tablets }) {
  for (const tablet of tablets) {
    tablet.setLine(LINES.office);
    for (let nth = 0; nth < 2; nth++) {
      const at = FRIDAY + between(random, 0, 3 * HOUR);
      scheduler.at(at, () => people.visit(tablet));
      scheduler.at(at + 5 * MINUTE, () => tablet.sync());
    }
    scheduler.at(FRIDAY + between(random, 3 * HOUR, 4 * HOUR), () => people.correct(tablet));
    scheduler.at(FRIDAY + 4 * HOUR + between(random, 0, 20 * MINUTE), () => tablet.sync());
    scheduler.at(FRIDAY + 5 * HOUR, () => {
      tablet.setLine(null);
      if (random.chance(0.65)) tablet.setClock(random.int(-300, 300) * MINUTE);
    });
    // Charged over night, and sometimes the app starts afresh in the morning.
    if (random.chance(0.4)) scheduler.at(FRIDAY + 13 * HOUR, () => tablet.powerOff());
  }
}

function planWeekend({ random, scheduler, people, tablets }) {
  const from = FRIDAY + 14 * HOUR, to = FRIDAY + 2 * DAY + 10 * HOUR;
  const sometime = () => between(random, from, to);
  for (const tablet of tablets) {
    for (let nth = random.int(3, 7); nth > 0; nth--) scheduler.at(sometime(), () => people.visit(tablet));
    for (let nth = random.int(2, 5); nth > 0; nth--) scheduler.at(sometime(), () => people.correct(tablet));
    if (random.chance(0.5)) scheduler.at(sometime(), () => people.withdraw(tablet));
    // A few bars on the phone for some minutes.
    for (let nth = random.int(0, 2); nth > 0; nth--) {
      const at = sometime();
      scheduler.at(at, () => { tablet.setLine(LINES.road); tablet.sync(); });
      scheduler.at(at + random.int(1, 90) * 1000, () => tablet.setLine(null));
    }
    for (let nth = random.int(0, 2); nth > 0; nth--) {
      scheduler.at(sometime(), () => tablet.planCut(random.int(0, 8), random.next()));
    }
  }
}

function planOffice({ random, scheduler, office }) {
  for (let at = FRIDAY + 6 * HOUR; at < FRIDAY + 2 * DAY + 23 * HOUR; at += 6 * HOUR) scheduler.at(at, () => office.housekeeping());
  for (let nth = random.int(1, 3); nth > 0; nth--) {
    scheduler.at(between(random, FRIDAY + HOUR, FRIDAY + 2 * DAY + 20 * HOUR),
      () => office.powerOff({ minutes: random.int(1, 90), loseIndex: random.chance(0.6) }));
  }
  if (random.chance(0.4)) {
    scheduler.at(FRIDAY + 2 * DAY + 19 * HOUR, () => office.planCut(random.int(0, 12), random.next()));
  }
}

const MONDAY = FRIDAY + 2 * DAY + 18 * HOUR;

function planMonday({ random, scheduler, people, tablets }) {
  for (const tablet of tablets) {
    if (random.chance(0.6)) scheduler.at(MONDAY + between(random, 0, 50 * MINUTE), () => people.visit(tablet));
    scheduler.at(MONDAY + between(random, 30 * MINUTE, 58 * MINUTE), () => people.correct(tablet));
    // The phone network sets the clock right, before or after the first sync.
    scheduler.at(MONDAY + between(random, 55 * MINUTE, 75 * MINUTE), () => tablet.setClock(0));
    scheduler.at(MONDAY + HOUR, () => tablet.setLine(LINES.office));
    scheduler.at(MONDAY + HOUR + between(random, 0, 20_000), () => tablet.sync());
    scheduler.at(MONDAY + 90 * MINUTE + between(random, 0, 20_000), () => tablet.sync());
  }
  // Going through doubtful readings: one after the other looks at the latest state and corrects it.
  for (let thread = random.int(2, 4); thread > 0; thread--) {
    const from = MONDAY + 2 * HOUR + between(random, 0, 2 * HOUR), turns = random.int(3, 6);
    let reading = null;
    for (let turn = 0; turn < turns; turn++) {
      const tablet = random.pick(tablets), at = from + turn * 12 * MINUTE;
      scheduler.at(at, () => tablet.sync(() => {
        reading ??= people.pickReading(tablet);
        people.correct(tablet, reading);
      }));
      scheduler.at(at + 6 * MINUTE, () => tablet.sync());
    }
  }
}

// Everybody has a good line and syncs until nothing is left to send; then the log is tidied up, the hub starts once more,
// and a new notebook fetches everything from the beginning.
function planEnd(world) {
  const { random, scheduler, office, tablets } = world;
  const from = MONDAY + 7 * HOUR;
  scheduler.at(from - 2 * HOUR, () => office.disk.cancelCut());
  for (const tablet of tablets) {
    scheduler.at(from - 2 * HOUR, () => tablet.disk.cancelCut());
    scheduler.at(from, () => { tablet.powerOn(); tablet.setLine(LINES.final); });
    for (let round = 1; round <= 3; round++) scheduler.at(from + round * 10 * MINUTE + between(random, 0, 5 * MINUTE), () => tablet.sync());
  }
  scheduler.at(from + 50 * MINUTE, () => office.housekeeping());
  scheduler.at(from + 51 * MINUTE, () => office.powerOff({ minutes: 1, loseIndex: random.chance(0.6) }));
  scheduler.at(from + 60 * MINUTE, () => {
    const newcomer = world.tablet('n09');
    newcomer.setLine(LINES.final);
    newcomer.sync();
    tablets.push(newcomer);
  });
}

// Runs one seed. `problems` is empty when everything a person can see is as it should be.
export async function runSeed(seed, parts) {
  const world = createWorld(seed, parts);
  for (const plan of [planFriday, planWeekend, planOffice, planMonday, planEnd]) plan(world);
  await world.scheduler.run();
  const { oracle, office, tablets, trace } = world;
  const problems = oracle.checkEnd({ hub: office.hub(), apps: tablets.map(tablet => tablet.app()) });
  return { seed, problems, readings: oracle.size(), trace: trace.lines };
}
