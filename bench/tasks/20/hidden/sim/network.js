// The line between notebooks and hub: slow, and now and then a request or an answer is lost. Seen from the notebook both
// losses look the same.
import { TidewellError } from '../src/errors.js';

const TIMEOUT_MS = 20_000;

// `quality` gives the line of a notebook at this moment: { up, lostRequests, lostAnswers, latency: [low, high] }.
export function createNetwork({ scheduler, random, hub, report }) {
  return {
    // The link of one running notebook app. After `isAlive` turns false nothing leaves it and nothing arrives.
    linkFor({ id, quality, isAlive }) {
      return {
        send: text => new Promise((resolve, reject) => {
          const settle = (ms, done) => scheduler.after(ms, () => { if (isAlive()) done(); });
          const fail = code => reject(new TidewellError(code));
          const line = quality();
          if (!isAlive()) return;
          if (!line.up) { settle(200, () => fail('LINK_DOWN')); return; }
          const delay = () => random.int(...line.latency);
          if (random.chance(line.lostRequests)) { settle(TIMEOUT_MS, () => fail('LINK_TIMEOUT')); return; }
          const answerLost = random.chance(line.lostAnswers), back = delay();
          scheduler.after(delay(), () => {
            const answer = hub.receive(text);
            if (answer === null || answerLost) {
              if (answer !== null) report(id, 'answer-lost');
              settle(TIMEOUT_MS, () => fail('LINK_TIMEOUT'));
            } else settle(back, () => resolve(answer));
          });
        }),
      };
    },
  };
}
