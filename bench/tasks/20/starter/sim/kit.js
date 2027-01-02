// Small pieces for tests: a clock that is set by hand, ops without a notebook, and an office with a hub and some notebooks.
import { formatStamp } from '../src/clock/stamps.js';
import { createMemDisk } from '../src/disk/mem-disk.js';
import { amendOp, recordOp, withdrawOp } from '../src/domain/ops.js';
import { TidewellError } from '../src/errors.js';
import { openHub } from '../src/hub/hub.js';
import { openNotebook } from '../src/notebook/notebook.js';

export const START = Date.UTC(2026, 2, 6, 12);
export const MINUTE = 60_000;

export function createTime(start = START) {
  let time = start;
  return { now: () => time, pass(ms) { time += ms; }, set(next) { time = next; } };
}

// Ops by hand. `minute` is the stamp's wall time after START, `count` its count.
export const stampAt = (minute, node = 'n01', count = 0) => formatStamp({ wall: START + minute * MINUTE, count, node });

export const madeRecord = (notebook, number, minute, given = {}) => recordOp({ notebook, number, visit: null, stamp: stampAt(minute, notebook),
  well: 'W-03', takenAt: START + minute * MINUTE, measure: 'level', ...given, fields: { value: 1, ...given.fields } });

export const madeAmend = (notebook, number, minute, reading, fields, count = 0) =>
  amendOp({ notebook, number, visit: null, stamp: stampAt(minute, notebook, count), reading, measure: 'level', fields });

export const madeWithdraw = (notebook, number, minute, reading) =>
  withdrawOp({ notebook, number, visit: null, stamp: stampAt(minute, notebook), reading });

// A line to a hub that can be told to lose things: `faults` are used up one per request, as 'down', 'request' or 'answer'.
export function createFaultyLink(receive) {
  const faults = [], sent = [];
  return {
    faults,
    sent,
    async send(text) {
      const fault = faults.shift();
      if (fault === 'down') throw new TidewellError('LINK_DOWN');
      sent.push(JSON.parse(text));
      if (fault === 'request') throw new TidewellError('LINK_TIMEOUT');
      const answer = receive(text);
      if (fault === 'answer') throw new TidewellError('LINK_TIMEOUT');
      return answer;
    },
  };
}

// A hub and notebooks on one clock. `restart` starts the hub or a notebook anew from its disk.
export function createOffice(ids, { limits, segmentOps = 8, time = createTime() } = {}) {
  const hubDisk = createMemDisk(), office = { time, hubDisk, notebooks: {}, links: {}, disks: {} };
  office.restartHub = () => { office.hub = openHub({ disk: hubDisk.attach(), now: time.now, limits, segmentOps }); return office.hub; };
  office.restart = id => {
    office.notebooks[id] = openNotebook({ id, disk: office.disks[id].attach(), link: office.links[id], now: time.now, sleep: async () => {}, limits });
    return office.notebooks[id];
  };
  office.restartHub();
  for (const id of ids) {
    office.hub.enrol(id);
    office.disks[id] = createMemDisk();
    office.links[id] = createFaultyLink(text => office.hub.handle(text));
    office.restart(id);
  }
  return office;
}
