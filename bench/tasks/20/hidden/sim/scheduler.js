// Virtual time. Events run one after another in the order of their time; whatever promises an event settles has come to
// rest before the next one starts, so a seed always gives the same run.
const settled = () => new Promise(resolve => { setImmediate(resolve); });

export function createScheduler(start) {
  const events = [];
  let now = start, order = 0, failure = null;

  return {
    now: () => now,
    at(time, run) {
      const event = { time: Math.max(time, now), order: order++, run };
      let place = events.length;
      while (place > 0 && events[place - 1].time > event.time) place -= 1;
      events.splice(place, 0, event);
    },
    after(ms, run) { this.at(now + ms, run); },
    // An error nobody waits for ends the run.
    fail(error) { failure ??= error; },
    // Runs events until none is left.
    async run() {
      while (events.length) {
        const event = events.shift();
        now = event.time;
        event.run();
        await settled();
        if (failure) throw failure;
      }
    },
  };
}
