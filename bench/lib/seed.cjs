// The seed that hidden tests with random parts draw from. A batch has one (batch.json's `seed`); each run is graded by a seed made
// from it, the task and the round, so every mode and build of a round meets the same cases and another round other ones. Only the
// grading command gets it, as BENCH_SEED; the app and the solver never do.
const crypto = require('node:crypto');

const SEED_ENV = 'BENCH_SEED', SEEDS = 2 ** 31;

const drawSeed = () => crypto.randomInt(SEEDS);
const isSeed = value => Number.isInteger(value) && value >= 0 && value < SEEDS;
const gradingSeed = (batchSeed, task, round) =>
  crypto.createHash('sha256').update(JSON.stringify([batchSeed, String(task), round])).digest().readUInt32BE(0) % SEEDS;
// An environment without a seed this computer happens to have set; Windows takes the name in any case.
const withoutSeed = env => Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== SEED_ENV));

module.exports = { SEED_ENV, drawSeed, isSeed, gradingSeed, withoutSeed };
