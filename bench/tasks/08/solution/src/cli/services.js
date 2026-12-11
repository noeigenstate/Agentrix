import { createNoticeBus } from '../core/noticeBus.js';
import { createCirculationService } from '../features/circulation.js';
import { createFineService } from '../features/fines.js';
import { createHoldService } from '../features/holds.js';
import { createReportService } from '../features/reports.js';
import { createFineStore } from '../store/fineStore.js';
import { createHoldStore } from '../store/holdStore.js';

// The services the hold, notice, fine and report commands share, all on the command's data folder and clock.
export function createServices(ctx) {
  const { dataDir, now, stores } = ctx;
  const noticeBus = createNoticeBus(dataDir, { now });
  const holds = createHoldStore(dataDir);
  const fines = createFineStore(dataDir);
  const circulation = createCirculationService({ ...stores, now });
  return {
    noticeBus,
    holds: createHoldService({ ...stores, holds, circulation, noticeBus, now }),
    fines: createFineService({ ...stores, fines, noticeBus, now }),
    reports: createReportService({ ...stores, holds, fines, noticeBus, now }),
  };
}
