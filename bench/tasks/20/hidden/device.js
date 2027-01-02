// A hub that can be restarted and notebooks put together by hand: everything is the grader's own copy except the one part a
// point puts in, `createUploader` or `createResumePoint`.
import { createStampClock } from './src/clock/stamp-clock.js';
import { createMemDisk } from './src/disk/mem-disk.js';
import { openHub } from './src/hub/hub.js';
import { openOutbox } from './src/notebook/outbox.js';
import { openReplica } from './src/notebook/replica.js';
import { openTray } from './src/notebook/tray.js';
import { createCaller } from './src/sync/caller.js';
import { openInFlight } from './src/sync/in-flight.js';
import { readLimits } from './src/sync/limits.js';
import { createPuller } from './src/sync/puller.js';
import { createResumePoint as ownResumePoint } from './src/sync/resume-point.js';
import { createSession } from './src/sync/session.js';
import { createUploader as ownUploader } from './src/sync/uploader.js';
import { createFaultyLink, createTime, madeRecord } from './sim/kit.js';

// Sessions run out after an hour.
export function createServer({ time = createTime(), segmentOps = 8 } = {}) {
  const disk = createMemDisk();
  const server = {
    time,
    restart() { server.hub = openHub({ disk: disk.attach(), now: time.now, segmentOps, limits: { sessionMs: 3_600_000 } }); },
    // Every op the hub has logged, in order.
    received() {
      const { session } = server.ask({ type: 'open', notebook: 'n09' });
      return server.ask({ type: 'pull', session, after: 0, limit: 1000 }).entries.map(entry => entry.op);
    },
    ask: message => JSON.parse(server.hub.handle(JSON.stringify(message))),
  };
  server.restart();
  server.hub.enrol('n09');
  return server;
}

export function createDevice(server, id, { createUploader = ownUploader, createResumePoint = ownResumePoint, limits: given = {} } = {}) {
  const disk = createMemDisk(), now = server.time.now;
  server.hub.enrol(id);
  const device = { id, disk, made: 0, lose: null, onAnswer: null };
  const link = createFaultyLink(text => {
    const answer = server.hub.handle(text);
    device.onAnswer?.(JSON.parse(text));
    return answer;
  });

  // Starts the app from its files, perhaps with other limits. A lost answer is not waited out: it ends the push.
  device.restart = (more = {}) => {
    const handle = disk.attach(), limits = readLimits({ ...given, attempts: 1, ...more });
    const outbox = openOutbox(handle), tray = openTray(handle), replica = openReplica(handle, { stampClock: createStampClock({ node: id, now }) });
    const resumePoint = createResumePoint({ replica });
    const { ask } = createSession({ notebookId: id, call: createCaller({ link, sleep: async () => {}, limits }) });
    const parts = { resumePoint, ask, limits };
    const uploader = createUploader({ ...parts, notebookId: id, outbox, tray, inFlight: openInFlight(handle) }), puller = createPuller(parts);
    Object.assign(device, { outbox, tray, replica, resumePoint, push: () => uploader.push().finally(() => { device.lose = null; }), pull: () => puller.pull() });
  };
  device.restart();

  device.faults = link.faults;
  device.make = (count = 1, build = number => madeRecord(id, number, number)) => Array.from({ length: count }, () => {
    const op = build(device.made += 1);
    device.outbox.add(op);
    device.replica.takeOwn(op);
    return op;
  });
  device.batches = () => link.sent.filter(message => message.type === 'deliver');
  // Loses the answer to the next deliver request of the next push, or the request itself.
  device.loseAnswer = (fault = 'answer') => { device.lose = fault; };
  const send = link.send;
  link.send = text => {
    if (device.lose && JSON.parse(text).type === 'deliver') {
      link.faults.unshift(device.lose);
      device.lose = null;
    }
    return send.call(link, text);
  };
  return device;
}
