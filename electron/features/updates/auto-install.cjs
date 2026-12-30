const fs = require('node:fs');
const { writeFileAtomic } = require('../../atomic-write.cjs');

// Silent until nothing held it for QUIET seconds, then COUNT seconds on the screen. They are counted one by one and never read off the clock: a clock that was set
// and a computer that slept show as a second that took more than JUMP_MS too long or too short, and the count starts again.
const SECOND = 1000, QUIET = 30, COUNT = 10, JUMP_MS = 3000;
// While it counts, `blocker` is asked every second and `laterBlocker`, which looks at the page and the processes, every LOOK_EVERY seconds; it takes LOOK_MOST_MS at most.
const LOOK_EVERY = 5, LOOK_MOST_MS = 20_000;
// How long until something that holds it is looked at again.
const HELD_MS = 5000, HELD_LATER_MS = 15_000, POSTPONED_MS = 60_000, RETRY_MS = 500, PASSING_LOOKS = 6;
// An app that is still here this long after it was told to quit did not install.
const GIVEN_UP_MS = 60_000;
const HOUR = 60 * 60_000, HOURS = [0, 1, 2, 6, 12];
// How long after each try that failed the next one waits; after the last the version is left to the owner.
const RETRY_HOURS = [1, 6, 24];
const retryAfter = (tries, now) => tries > RETRY_HOURS.length ? null : now + RETRY_HOURS[tries - 1] * HOUR;
// What the owner is told of each blocker; every other one is work. picture: one of an unsent message that only the page has (typed-drafts.cjs unheld).
const WAITS = { question: 'question', dialog: 'dialog', editor: 'unsaved', draft: 'unsaved', picture: 'picture', field: 'unsaved', dictation: 'unsaved', workspace: 'unsaved' };
const waitFor = kind => ({ waitingFor: WAITS[kind] ?? 'work' });

// The system's dialogs, and whether one is open.
function countDialogs(dialog) {
  let open = 0;
  const counted = name => async (...args) => {
    open++;
    try { return await dialog[name](...args); } finally { open--; }
  };
  return { showMessageBox: counted('showMessageBox'), showOpenDialog: counted('showOpenDialog'), showSaveDialog: counted('showSaveDialog'),
    showErrorBox: (...args) => dialog.showErrorBox(...args), anyOpen: () => open > 0 };
}

// What the last start left: version, the one the last automatic install was for, tries, how many it had, retryAt, when the next one is due, and window, how the
// window stood then, are written before the install begins, so a crash at any moment after it still counts as a try. postponedUntil: how long the owner put it off.
// Earlier versions wrote no tries: theirs was the first.
function readRecord(file, report) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') report(error); return null; }
}

function createRecord(file, report) {
  const last = readRecord(file, report), time = value => Number.isFinite(value) ? value : null;
  const record = { version: last?.version ?? null, tries: Number.isInteger(last?.tries) && last.tries > 0 ? last.tries : 1, retryAt: time(last?.retryAt), postponedUntil: time(last?.postponedUntil) };
  return Object.assign(record, {
    last,
    save(window) {
      const { version, tries, retryAt, postponedUntil } = record;
      const kept = { ...(version !== null && { version, tries, ...(retryAt !== null && { retryAt }) }), ...(window && { window }), ...(postponedUntil !== null && { postponedUntil }) };
      try {
        if (Object.keys(kept).length) writeFileAtomic(file, JSON.stringify(kept), undefined, { flush: true }); else fs.rmSync(file, { force: true });
        return true;
      } catch (error) { report(error); return false; }
    },
    count(version, now) {
      record.tries = version === record.version ? record.tries + 1 : 1;
      record.version = version; record.retryAt = retryAfter(record.tries, now);
    },
    // When the version that failed is tried again, null for never. A clock set back does not make the wait longer.
    nextTry(now) {
      const most = retryAfter(record.tries, now), { retryAt } = record;
      if (retryAt !== null && most !== null && retryAt <= most || retryAt === most) return retryAt;
      record.retryAt = most;
      record.save();
      return most;
    },
    // Until when it is put off, null for not. A clock set back does not make it longer than the longest delay there is.
    delay(now) {
      const until = record.postponedUntil, most = now + Math.max(...HOURS) * HOUR;
      if (until === null || until > now && until <= most) return until;
      record.postponedUntil = until > most ? most : null;
      record.save();
      return record.postponedUntil;
    },
  });
}

// Installs a downloaded update after its countdown, through the same install as the owner's button and without its questions.
// blocker() says at once whether something stands against it ('passing': only for a moment), laterBlocker() what takes a moment to find out; null for nothing.
// openAs: how the window stood before the automatic install this start comes from, else null.
function createAutoInstall({ file, updateManager, updatesIpc, enabled, blocker, laterBlocker, windowPlace, argv = process.argv,
  report = error => console.error('Automatic update:', error), now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const record = createRecord(file, report), { last } = record, openAs = argv.includes('--updated') && last?.window || null;
  // watched: the version it counts or waits for; seconds: how many are counted; round: changes with every new start of the count, so an older look says nothing any more.
  let watched = null, cancelled = null, seconds = 0, round = 0, timer = null, launching = false;

  function forget() { record.version = null; record.save(); }
  // Whether the version that failed still waits for its next try, or for the owner.
  function waitsToRetry() {
    const retryAt = record.nextTry(now()), waits = retryAt === null || retryAt > now();
    updateManager.setAutoFailed(waits ? record.version : null, waits ? retryAt : null);
    return waits;
  }
  // The owner's own install of it later opens the window as usual, so how it stood is dropped.
  function fail() {
    record.save();
    waitsToRetry();
    // An installer that did not start took the update with it: it is fetched again for the owner or the next try to start.
    if (updateManager.getState().status === 'error') void updateManager.check();
  }

  function later(run, ms) { clearTimer(timer); timer = setTimer(run, ms); timer?.unref?.(); }
  function wait(ms) { const due = now() + ms; later(() => void tick(due), ms); }
  function restart() {
    clearTimer(timer); timer = null;
    round++; seconds = 0;
    if (watched === null) updateManager.setAuto(null); else void tick(now());
  }
  function plan() {
    if (launching) return;
    const { status, version } = updateManager.getState(), ready = enabled() && status === 'ready', waits = ready && version === record.version && waitsToRetry();
    const next = ready && !waits ? version : null;
    if (next !== null && next === watched) return;
    watched = next; restart();
    if (waits && record.retryAt !== null) later(plan, Math.min(POSTPONED_MS, record.retryAt - now()));
  }

  function blockedBy() { try { return blocker(); } catch (error) { report(error); return 'work'; } }
  async function blockedLater() { try { return await laterBlocker(); } catch (error) { report(error); return 'work'; } }
  function held() {
    const until = record.delay(now());
    // The owner's own install has begun.
    if (!launching && updateManager.getState().restarting) return waitFor('work');
    if (watched === cancelled) return { waitingFor: 'cancelled' };
    if (until !== null) return { waitingFor: 'postponed', until };
    const kind = blockedBy();
    return kind && kind !== 'passing' ? waitFor(kind) : null;
  }
  // The full count starts again once nothing holds it any more.
  function hold(auto, ms = HELD_MS) {
    round++; seconds = 0;
    updateManager.setAuto(auto);
    if (auto.waitingFor === 'postponed') wait(Math.min(POSTPONED_MS, auto.until - now())); else if (auto.waitingFor !== 'cancelled') wait(ms);
  }
  async function tick(due) {
    const mine = round;
    if (Math.abs(now() - due) > JUMP_MS) seconds = 0;
    let auto = held();
    if (auto) return hold(auto);
    // Neither part begins, and nothing installs, before a look that found nothing.
    if ([0, QUIET, QUIET + COUNT].includes(seconds)) {
      const asked = now(), kind = await blockedLater(), took = now() - asked;
      if (mine !== round) return;
      auto = held();
      if (auto || kind) return hold(auto ?? waitFor(kind), auto ? HELD_MS : HELD_LATER_MS);
      if (took < 0 || took > LOOK_MOST_MS) seconds = 0;
    } else if (seconds % LOOK_EVERY === 0) {
      void blockedLater().then(kind => { if (kind && mine === round) hold(waitFor(kind), HELD_LATER_MS); });
    }
    if (seconds === QUIET + COUNT) return launch();
    if (seconds < QUIET) updateManager.setAuto({ waitingFor: 'idle' });
    else if (seconds === QUIET) updateManager.setAuto({ installAt: now() + COUNT * SECOND });
    seconds++;
    wait(SECOND);
  }

  // The last look, in the same step as the turns are held: nothing the owner or the app does comes between it and the install.
  function mayInstall(version) {
    const state = updateManager.getState();
    return enabled() && state.status === 'ready' && state.version === version && !held() && !blockedBy();
  }
  function begin(version) {
    round++;
    record.count(version, now());
    if (!record.save(windowPlace())) return false;
    updateManager.setAuto(null);
    return true;
  }
  // What stands against it once the window is covered, null for nothing. A request the window made just before is waited for.
  async function lookCovered() {
    const kind = await blockedLater();
    for (let look = 0; !kind && look < PASSING_LOOKS && blockedBy() === 'passing'; look++) await new Promise(resolve => { setTimer(resolve, RETRY_MS); });
    return kind ?? blockedBy();
  }
  async function launch() {
    const version = watched, { channel } = updateManager.getState();
    let started = false, failed = false, counted = false, after = null;
    launching = true; round++;
    try {
      started = await updatesIpc.installUnasked(async (current, holdTurns, cover) => {
        if (!mayInstall(version)) return false;
        after = { waitingFor: 'idle' };
        if (!await cover()) return false;
        const kind = await lookCovered();
        if (kind) after = waitFor(kind);
        if (kind || !current() || !mayInstall(version)) return false;
        counted = true;
        return begin(version) && holdTurns();
      }, stays);
    } catch (error) { report(error); failed = true; }
    if (started) return later(updatesIpc.giveUp, GIVEN_UP_MS);
    launching = false;
    if (!failed && !counted) {
      // Something came in the last moment: the next look says what, or goes on if it is over. Once the window was covered it all starts again.
      if (after) hold(held() ?? after, HELD_LATER_MS); else wait(RETRY_MS);
      return plan();
    }
    watched = null;
    if (enabled() && updateManager.getState().channel === channel) {
      if (!counted) record.count(version, now());
      fail();
    } else forget();
    plan();
  }

  // The close was refused, or the app is still here long after its installer was ready.
  function stays() {
    clearTimer(timer);
    launching = false; watched = null;
    fail(); plan();
  }

  // An install that has begun is called back only by the app that stays.
  function assertNotBegun() { if (launching || updateManager.getState().restarting) throw new Error('已经开始安装更新，不能再取消或推迟。'); }

  if (record.version === updateManager.getState().currentVersion) forget();
  else if (record.version) {
    if (last.window) record.save();
    waitsToRetry();
  }
  plan();
  return {
    openAs, stateChanged: plan,
    // An install already begun goes on: its installer would end an app that stayed.
    settingsChanged() {
      updateManager.setAutoUpdate(enabled());
      plan();
    },
    // Until the app is started again, or a newer version is there.
    cancel() {
      assertNotBegun();
      if (watched === null) return;
      cancelled = watched; restart();
    },
    postpone(hours) {
      if (!HOURS.includes(hours)) throw new Error('未知的推迟时间。');
      assertNotBegun();
      cancelled = null; record.postponedUntil = hours ? now() + hours * HOUR : null;
      const saved = record.save();
      if (watched === null) plan(); else restart();
      if (!saved) throw new Error('这个选择没能保存，重新打开软件后会失效。');
    },
  };
}

function registerAutoInstallIpc({ handle, autoInstall }) {
  handle('updates:cancel-auto', () => autoInstall.cancel());
  handle('updates:postpone-auto', hours => autoInstall.postpone(hours));
}

module.exports = { GIVEN_UP_MS, createAutoInstall, registerAutoInstallIpc, countDialogs };
