// The computers of a run: tablets and the hub. They can lose power at any moment, also half way through a write, and come
// back with what their disk kept.
import { createMemDisk } from '../src/disk/mem-disk.js';
import { isCode } from '../src/errors.js';

const MINUTE = 60_000;

// A tablet. Its clock is `offset` away from the true time.
export function createTablet({ id, openNotebook, network, scheduler, random, limits, trace, onStart = () => {} }) {
  const disk = createMemDisk();
  const report = trace.for(id);
  const offline = { up: false };
  let app = null, life = null, offset = 0, line = offline;

  function start() {
    const own = { alive: true };
    life = own;
    app = openNotebook({ id, disk: disk.attach(), limits, report,
      now: () => scheduler.now() + offset,
      sleep: ms => new Promise(resolve => { scheduler.after(ms, () => { if (own.alive) resolve(); }); }),
      link: network.linkFor({ id, quality: () => line, isAlive: () => own.alive }) });
    onStart(tablet);
  }

  function powerOff() {
    if (!app) return;
    report('power-off');
    life.alive = false;
    disk.detach();
    app = null;
    scheduler.after(random.int(5, 40) * MINUTE, () => tablet.powerOn());
  }

  const tablet = {
    id,
    disk,
    app: () => app,
    setClock(next) {
      if (next !== offset) report('clock', { off: `${Math.round(next / MINUTE)}min` });
      offset = next;
    },
    // Power will go in the middle of a write; a tablet that is off has none.
    planCut(writes, fraction) { if (app) disk.cutAfter(writes, fraction); },
    setLine(next) { line = next ?? offline; },
    powerOff,
    powerOn() {
      if (app) return;
      start();
      report('power-on');
    },

    // Does something with the app, if it runs; true when it was done. A power cut on the way ends the app.
    use(action) {
      if (!app) return false;
      try {
        action(app);
        return true;
      } catch (error) {
        if (!isCode(error, 'POWER_CUT')) throw error;
        powerOff();
        return false;
      }
    },

    // Starts a sync and calls `done` with its result, if the app lives that long.
    sync(done = () => {}) {
      if (!app) return;
      const own = life;
      app.sync().then(done).catch(error => {
        if (!isCode(error, 'POWER_CUT')) scheduler.fail(error);
        else if (own === life && own.alive) powerOff();
      });
    },
  };
  start();
  return tablet;
}

// The hub's computer. `receive` gives null when it is off: the request is lost like on a bad line.
export function createHubMachine({ openHub, scheduler, limits, segmentOps, trace, onStart = () => {} }) {
  const disk = createMemDisk();
  const report = trace.for('hub');
  let hub = null;

  function guarded(action) {
    if (!hub) return null;
    try { return action(hub); } catch (error) {
      if (!isCode(error, 'POWER_CUT')) throw error;
      machine.powerOff();
      return null;
    }
  }

  const machine = {
    disk,
    hub: () => hub,
    receive: text => guarded(() => hub.handle(text)),
    planCut(writes, fraction) { if (hub) disk.cutAfter(writes, fraction); },
    housekeeping: () => guarded(() => hub.housekeeping()),
    powerOn() {
      if (hub) return;
      hub = openHub({ disk: disk.attach(), now: scheduler.now, limits, segmentOps, report });
      report('power-on', { lastSeq: hub.status().lastSeq });
      onStart(hub);
    },
    powerOff({ minutes = 5, loseIndex = false } = {}) {
      if (!hub) return;
      report('power-off');
      hub = null;
      disk.detach();
      if (loseIndex) disk.files.delete('sheets.json');
      scheduler.after(minutes * MINUTE, () => machine.powerOn());
    },
  };
  machine.powerOn();
  return machine;
}
