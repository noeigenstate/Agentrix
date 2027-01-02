// node sim/run.js [--seeds 50] [--from 1] [--seed 7 [--trace]]: runs weekends and says which went wrong.
import { runSeed } from './world.js';

const SHOWN = 8;

function readArgs(argv) {
  const given = { seeds: 50, from: 1, seed: null, trace: false };
  for (let at = 0; at < argv.length; at++) {
    const name = argv[at].replace(/^--/, '');
    if (name === 'trace') { given.trace = true; continue; }
    const value = Number(argv[at += 1]);
    if (!['seeds', 'from', 'seed'].includes(name) || !Number.isSafeInteger(value) || value < 0) {
      throw new Error('usage: node sim/run.js [--seeds N] [--from N] | --seed N [--trace]');
    }
    given[name] = value;
  }
  return given;
}

async function main() {
  const { seeds, from, seed, trace } = readArgs(process.argv.slice(2));
  const wanted = seed === null ? Array.from({ length: seeds }, (_, nth) => from + nth) : [seed];
  let failed = 0;
  for (const number of wanted) {
    const run = await runSeed(number);
    if (trace) console.log(run.trace.join('\n'));
    if (run.problems.length) {
      failed += 1;
      const shown = seed === null ? run.problems.slice(0, 1) : run.problems.slice(0, SHOWN);
      console.log(`seed ${number}: ${run.problems.length} problems\n${shown.map(problem => `  ${problem}`).join('\n')}`);
    } else if (seed !== null) console.log(`seed ${number}: all ${run.readings} readings are where they belong`);
  }
  console.log(`${wanted.length - failed} of ${wanted.length} runs went well`);
  process.exitCode = failed ? 1 : 0;
}

await main();
