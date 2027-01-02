import { Job } from './kit.js';
import { carriage } from './rates.js';
import { refusals } from './refusals.js';
import { sequence } from './sequence.js';
import { weigh } from './weights.js';
import { zoneOf } from './zones.js';

export function tariff(order) {
  const job = new Job(order);
  job.zone = zoneOf(job);
  job.billed = weigh(job);
  const refusal = refusals.find(([, fits]) => fits(job));
  if (refusal) return { refused: refusal[0] };
  job.write('BASE', carriage(job));
  for (const rule of sequence) {
    rule.run(job);
    if (job.ended) break;
  }
  return job.bill();
}
