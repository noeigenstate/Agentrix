// One sync: fetch, send, fetch again. Fetching first shows the user what has changed even when the line breaks while the
// own ops go up; fetching last brings what others sent in the meantime.
import { TidewellError, isCode } from '../errors.js';
import { createCaller } from './caller.js';
import { openInFlight } from './in-flight.js';
import { readLimits } from './limits.js';
import { createPuller } from './puller.js';
import { createResumePoint } from './resume-point.js';
import { createSession } from './session.js';
import { createUploader } from './uploader.js';

export function createSync({ notebookId, disk, link, outbox, tray, replica, sleep, limits: given, report }) {
  const limits = readLimits(given);
  const inFlight = openInFlight(disk);
  const resumePoint = createResumePoint({ replica });
  const { ask } = createSession({ notebookId, call: createCaller({ link, sleep, limits, report }), report });
  const uploader = createUploader({ notebookId, outbox, tray, inFlight, resumePoint, ask, limits, report });
  const puller = createPuller({ resumePoint, ask, limits, report });
  let running = null;

  async function exchange() {
    const result = { ok: true, reason: null, received: 0, delivered: 0 };
    try {
      result.received += await puller.pull();
      result.delivered += await uploader.push();
      result.received += await puller.pull();
    } catch (error) {
      if (!(error instanceof TidewellError) || isCode(error, 'POWER_CUT', 'DAMAGED')) throw error;
      Object.assign(result, { ok: false, reason: error.code });
    }
    report('sync', result);
    return result;
  }

  return {
    // A second call while one is under way waits for the same exchange.
    run() {
      running ??= exchange().finally(() => { running = null; });
      return running;
    },
  };
}
