// The letters between a project's Researcher and its Engineering Manager, in one private file per project. A letter is on disk before
// its sender hears that it was sent. Main is the only writer, so what was read once stays in memory.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { retryFileOperation } = require('../../file-retry.cjs');

const FORMAT = 'agentrix.letters';
const ROUTES = {
  researcher: { to: 'manager', kinds: ['task', 'change', 'word'] },
  manager: { to: 'researcher', kinds: ['report', 'question', 'objection'] },
};
const ENDS = ['done', 'failed'], ASKS = ['question', 'objection'];
// Finished tasks and loose words kept. Whatever waits or belongs to an open task always stays.
// So does what the Researcher has not dealt with and its task, the newest KEPT_UNDEALT letters of it.
const KEPT_TASKS = 10, KEPT_WORDS = 50, KEPT_UNDEALT = 100;
const LETTER_LIMIT = 32 * 1024 * 1024;
// What one message to a CLI may carry, as for the owner's own (validate.cjs).
const PICTURE_LIMIT = 8;
const SAVE_MS = 1000, SHARING = new Set(['EPERM', 'EACCES', 'EBUSY']);

const refuse = words => { throw Object.assign(new Error(words), { refusal: words }); };
const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const count = value => Number.isSafeInteger(value) && value >= 0;
const validWords = input => typeof input?.text === 'string' && Array.isArray(input.images) && input.images.every(image => typeof image === 'string');
const validLetter = letter => typeof letter?.id === 'string' && count(letter.no) && ROUTES[letter.from]?.kinds.includes(letter.kind)
  && Object.hasOwn(ROUTES, letter.to) && typeof letter.title === 'string' && typeof letter.text === 'string' && count(letter.at)
  && ['waiting', 'delivered'].includes(letter.state) && (letter.task === undefined || count(letter.task))
  && (letter.paused === undefined || count(letter.paused)) && [undefined, true, false].includes(letter.stale)
  && (letter.owner === undefined || Array.isArray(letter.owner) && letter.owner.every(validWords));
const validState = state => state?.format === FORMAT && state.version === 1 && [state.tasks, state.others, state.order].every(count)
  && Array.isArray(state.letters) && state.letters.every(validLetter);

// A letter to the Researcher is dealt with once a turn that carried it has completed: `dealt` is false from that turn's start until then. One without the mark,
// as in files of earlier versions, was read. One whose turn was cut off waits again, under a name of its own (`again`), as a notice by its old one is over.
const isCutOff = letter => letter.to === 'researcher' && letter.state === 'delivered' && letter.dealt === false;
const waitsAgain = ({ dealt: _dealt, ...letter }) => ({ ...letter, state: 'waiting', again: randomUUID().slice(0, 8) });
const withDealt = ({ dealt: _dealt, ...letter }) => letter;
// A task or change handed over before the Researcher has read a word of the owner's from after the last stop of the manager (`stale`) wakes nobody, resumes
// nothing and is paused as it is written. Whether a letter that waits in a file of an earlier version is one is not known, so it wakes nobody.
const withStale = letter => letter.owner && letter.stale === undefined && waitsForManager(letter) ? { ...letter, stale: true } : letter;
const letterName = ({ id, again }) => again ? `${id}~${again}` : id;
// How the ids of letters dealt with stand among those taken (the file beside the project's).
const dealtMark = id => `dealt:${id}`;

// The owner's Stop of the manager pauses its tasks, begun or not, until the owner resumes each: `paused`, the time of it, stands on the letter that
// handed the task over, and on a waiting word that names none, which goes with the first one resumed. `resumes`: the letter that resumed its task.
const waitsForManager = ({ to, state }) => to === 'manager' && state === 'waiting';
const pausesOf = letters => new Map(letters.filter(({ kind, paused }) => kind === 'task' && paused).map(({ no, paused }) => [no, paused]));
const withoutPause = ({ paused: _paused, ...letter }) => letter;
function isPausedIn(letters) {
  const pauses = pausesOf(letters);
  return ({ to, task, paused }) => to === 'manager' && pauses.size > 0 && (task === undefined ? !!paused : pauses.has(task));
}

// Whether the manager may work on it: not paused, and begun and not over, or with work on it that waits. Older words on such a task go along.
const goesOn = (letters, task) => !pausesOf(letters).has(task) && (tasksOf(letters).some(({ no, state }) => no === task && !ENDS.includes(state))
  || letters.some(letter => waitsForManager(letter) && letter.task === task && (letter.kind !== 'word' || letter.resumes)));

// Each task with where it stands. A letter to the manager counts from the moment it was delivered, one of the manager's from its writing: one on its
// way leaves the task where it was, and a change that waits while the manager reports the task done opens it again once it is there. `waiting`: never
// begun. `question`, `objection`: the two leads are settling it. `at`: when it was handed over, `since`: when its state began.
function tasksOf(letters) {
  const tasks = new Map(letters.filter(letter => letter.kind === 'task')
    .map(({ no, title, at }) => [no, { no, title, state: 'waiting', last: null, at, since: at }]));
  const enter = (task, state, since) => { if (task.state !== state) Object.assign(task, { state, since }); };
  for (const letter of letters.filter(({ order }) => order !== undefined).sort((a, b) => a.order - b.order)) {
    const task = tasks.get(letter.task);
    if (!task) continue;
    if (letter.from === 'manager') {
      enter(task, letter.result ?? letter.kind, letter.at);
      task.last = { status: task.state, text: letter.text, at: letter.at };
    } else if (letter.kind !== 'word' || ASKS.includes(task.state) && !letter.resumes) enter(task, 'working', letter.deliveredAt ?? letter.at);
  }
  return [...tasks.values()];
}

// The same with their pauses. One that has ended is paused only while something on it still waits.
function withPauses(letters) {
  const pauses = pausesOf(letters), waits = new Set(letters.filter(waitsForManager).map(({ task }) => task));
  const isPaused = ({ no, state }) => pauses.has(no) && (!ENDS.includes(state) || waits.has(no));
  return tasksOf(letters).map(task => isPaused(task) ? { ...task, paused: pauses.get(task.no) } : task);
}

function pruned(letters) {
  const open = new Set([...letters.filter(letter => letter.state === 'waiting'), ...letters.filter(isCutOff).slice(-KEPT_UNDEALT)]);
  const waits = new Set([...open].map(letter => letter.task));
  const over = new Set(tasksOf(letters).filter(task => ENDS.includes(task.state) && !waits.has(task.no)).slice(0, -KEPT_TASKS).map(task => task.no));
  const loose = new Set(letters.filter(letter => letter.task === undefined && !open.has(letter)).slice(0, -KEPT_WORDS));
  return letters.filter(letter => !over.has(letter.task) && !loose.has(letter));
}

function save(file, state) {
  const until = Date.now() + SAVE_MS;
  for (;;) {
    try { return writeFileAtomic(file, JSON.stringify(state), undefined, { flush: true }); }
    // On Windows writeFileAtomic has itself waited between its tries.
    catch (error) { if (process.platform !== 'win32' || !SHARING.has(error.code) || Date.now() >= until) throw error; }
  }
}

function letterHead({ from, kind, task, title, result }) {
  if (from === 'manager') return `[Agentrix] From the Engineering Manager · ${task === undefined ? 'earlier work' : `task ${task}`} ${result ?? kind}`;
  const about = task === undefined ? '' : `task ${task} "${title}"`;
  return `[Agentrix] From the Researcher · ${{ task: about, change: `change to ${about}`, word: about ? `word on ${about}` : 'word' }[kind]}`;
}
const picturesOf = ({ owner = [] }) => owner.flatMap(input => input.images);
function letterText(letter) {
  const { owner = [], text } = letter, pictures = picturesOf(letter).length;
  const words = owner.map(input => input.text).filter(said => said.trim()).join('\n\n');
  return [letterHead(letter), letter.resumes && "This task was paused by the owner's Stop. The owner lets it go on again.", owner.length && `The owner's words:\n${words || '(Only pictures.)'}`,
    pictures && `(Pictures of the owner: ${pictures}.${pictures > PICTURE_LIMIT ? ` Only the first ${PICTURE_LIMIT} are attached.` : ''})`,
    text && (owner.length ? `Note of the Researcher:\n${text}` : text)].filter(Boolean).join('\n\n');
}
// The one system notice that carries these letters. lead-runs.cjs isNoticeText knows it again in a history by its first line.
const noticeText = letters => letters.map(letterText).join('\n\n');
// The owner's pictures that go with it, and how many of the waiting letters one notice takes for them; the others go in the next one.
const noticeImages = letters => letters.flatMap(picturesOf).slice(0, PICTURE_LIMIT);
function oneNotice(letters) {
  let pictures = 0;
  const over = letters.findIndex((letter, index) => (pictures += picturesOf(letter).length) > PICTURE_LIMIT && index > 0);
  return over < 0 ? letters : letters.slice(0, over);
}

function createLetters({ folder, now = Date.now, report = () => {} }) {
  // behind: by project, the ids of the letters a live conversation took and the project's file does not name so yet.
  // isStopped: whether the owner stopped a project's Researcher (knowStops).
  const states = new Map(), behind = new Map();
  let isStopped = () => false;
  const fileOf = projectId => {
    if (typeof projectId !== 'string' || !/^[\w-]{1,100}$/.test(projectId)) throw new Error('Invalid project id');
    return path.join(folder, `letters-${projectId}.json`);
  };
  // A file that cannot be understood is kept beside the new one and named to the Researcher. One that cannot be read or moved stays
  // where it is and nothing is written over it.
  function load(projectId) {
    const known = states.get(projectId);
    if (known) return known;
    const file = fileOf(projectId);
    let state = { format: FORMAT, version: 1, tasks: 0, others: 0, order: 0, letters: [] }, text;
    try { text = retryFileOperation(() => fs.readFileSync(file, 'utf8'), { read: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (text !== undefined) {
      let saved;
      try { saved = JSON.parse(text); } catch { /* Damaged, as below. */ }
      if (validState(saved)) state = saved;
      else {
        const damaged = `${file}.${now()}-${randomUUID()}.damaged`;
        retryFileOperation(() => fs.renameSync(file, damaged));
        state = { ...state, damaged };
        // Written at once: a restart before the next letter would otherwise know nothing of it.
        try { save(file, state); } catch (error) { report(error); }
        report(new Error(`The letters of a project could not be read. Their file is kept as ${path.basename(damaged)}.`));
      }
    }
    const ids = takenIds(projectId);
    states.set(projectId, state);
    if (ids) {
      take(projectId, ids);
      try { saveTaken(projectId); } catch (error) { report(error); }
    }
    // No turn of the last start goes on. The file says the same of these until the next save, and a letter on its way then goes anew as well.
    const loaded = states.get(projectId), isOpen = letter => isCutOff(letter) || letter.to === 'researcher' && letter.state === 'waiting';
    states.set(projectId, { ...loaded, letters: loaded.letters.map(letter => isOpen(letter) ? waitsAgain(letter) : withStale(letter)) });
    return states.get(projectId);
  }
  function store(projectId, state) {
    save(fileOf(projectId), state);
    states.set(projectId, state);
    if (!behind.delete(projectId)) return;
    // One left behind names only letters this file has as delivered.
    try { retryFileOperation(() => fs.rmSync(takenFile(projectId), { force: true })); } catch (error) { report(error); }
  }

  // The project's file is written whole, with every picture. Where the disk refuses that, the ids alone go beside it, and count at the next start.
  const takenFile = projectId => `${fileOf(projectId)}.taken`;
  function takenIds(projectId) {
    let text;
    try { text = retryFileOperation(() => fs.readFileSync(takenFile(projectId), 'utf8'), { read: true }); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    try { return [JSON.parse(text)].flat(); } catch (error) { report(error); return []; }
  }
  function take(projectId, ids) {
    const state = states.get(projectId), taken = letter => letter.state === 'waiting' && ids.includes(letter.id);
    const begun = letter => ({ ...letter, state: 'delivered', deliveredAt: now(), order: letter.order ?? state.order, ...(letter.to === 'researcher' && { dealt: false }) });
    const ended = letter => isCutOff(letter) && ids.includes(dealtMark(letter.id)) ? withDealt(letter) : letter;
    behind.set(projectId, [...behind.get(projectId) ?? [], ...ids]);
    states.set(projectId, { ...state, order: state.order + 1,
      letters: state.letters.map(letter => ended(taken(letter) ? begun(letter) : letter)) });
  }
  function saveTaken(projectId) {
    try { store(projectId, states.get(projectId)); }
    catch (error) {
      writeFileAtomic(takenFile(projectId), JSON.stringify(behind.get(projectId)), undefined, { flush: true });
      report(error);
    }
  }

  function check({ from, to, kind, task, result }, letters) {
    const route = ROUTES[from];
    if (!route) refuse('Only the Researcher and the Engineering Manager write letters.');
    if (to === 'owner') refuse(`The ${from === 'manager' ? 'Engineering Manager reports to the Researcher' : 'Researcher answers in its own conversation'}: no letter goes to the owner.`);
    if (to !== route.to || !route.kinds.includes(kind)) {
      refuse(from === 'manager' ? 'The Engineering Manager only reports to the Researcher: use report.' : 'The Researcher writes to the Engineering Manager: use hand_over or tell_manager.');
    }
    if ((kind === 'report') !== ENDS.includes(result)) refuse('A report says done or failed.');
    const tasks = letters.filter(letter => letter.kind === 'task').map(letter => letter.no);
    // Loose words need no task, and neither does the manager's work from before the positions were split.
    const loose = task === undefined && ['word', 'report', 'question'].includes(kind);
    if (kind === 'task' ? task !== undefined : !loose && !tasks.includes(task)) {
      refuse(`${task === undefined ? 'Name the task.' : `There is no task ${task}.`} ${tasks.length ? `Tasks: ${tasks.join(', ')}.` : 'No task was handed over yet.'}`);
    }
    if (kind !== 'objection') return;
    const objected = letters.findIndex(letter => letter.kind === 'objection' && letter.task === task);
    if (objected >= 0 && letters.slice(objected).some(letter => letter.from === 'researcher' && letter.task === task)) {
      refuse(`You objected to task ${task} once and the Researcher answered. Ask the owner through the Researcher: report it with status question.`);
    }
  }

  function waiting(projectId, to) {
    const mine = load(projectId).letters.filter(letter => letter.state === 'waiting' && (letter.to === 'researcher') === (to === 'researcher'));
    return [...mine.filter(letter => letter.first), ...mine.filter(letter => !letter.first)];
  }

  return {
    add(projectId, letter) {
      const state = load(projectId), { from, to, kind, title, text = '', owner = [], first, result } = letter, opens = kind === 'task';
      const stale = letter.stale ?? (owner.length ? false : undefined);
      check(letter, state.letters);
      if (!Array.isArray(owner) || !owner.every(validWords)) throw new Error('Invalid owner words');
      const size = owner.reduce((sum, input) => sum + input.text.length + input.images.reduce((all, image) => all + image.length, 0), text.length);
      if (size > LETTER_LIMIT) refuse('The owner\'s pictures of this turn are too large for one letter. Nothing was sent.');
      const tasks = state.tasks + (opens ? 1 : 0), others = state.others + (opens ? 0 : 1), task = opens ? tasks : letter.task;
      const about = oneLine(title) || state.letters.find(other => other.kind === 'task' && other.no === task)?.title || '';
      if (opens && !about) refuse('A task needs a title.');
      // A change handed over since words of the owner's from after the Stop, or their Continue, resumes a paused task; any other letter on it waits with it.
      const resumes = pausesOf(state.letters).has(task) && (letter.resumes === true || kind === 'change' && stale === false);
      const isOver = kind === 'report' && !state.letters.some(other => waitsForManager(other) && other.task === task);
      const frees = other => (resumes || isOver) && other.kind === 'task' && other.no === task || resumes && other.task === undefined;
      const at = now(), pauses = stale && ['task', 'change'].includes(kind) && !goesOn(state.letters, task);
      const stops = other => pauses && !other.paused && other.kind === 'task' && other.no === task;
      const before = state.letters.map(other => other.paused && frees(other) ? withoutPause(other) : stops(other) ? { ...other, paused: at } : other);
      const added = { id: randomUUID(), no: opens ? tasks : others, from, to, kind, ...(task !== undefined && { task }), title: about, text,
        ...(owner.length && { owner: owner.map(input => ({ text: input.text, images: [...input.images] })) }), ...(stale !== undefined && { stale }), ...(first === true && { first }), ...(resumes && { resumes }),
        ...(opens && pauses && { paused: at }), at, state: 'waiting', ...(result && { result }), ...(from === 'manager' && { order: state.order }) };
      try { store(projectId, { ...state, tasks, others, order: state.order + 1, letters: pruned([...before, added]) }); }
      catch (error) {
        report(error);
        refuse('The letter could not be saved, so nothing was sent. Say so and try again later.');
      }
      return { ...added };
    },
    // In the order they are delivered. Without two positions the one lead is the manager's conversation.
    waiting,
    // Those of them that may go: nothing on a paused task.
    ready(projectId, to) {
      const isPaused = isPausedIn(load(projectId).letters);
      return waiting(projectId, to).filter(letter => !isPaused(letter));
    },
    // The owner stopped the manager: every task under way, and every letter that waits, or of these those in `among`. It holds in this run of the app
    // although its save may throw.
    pause(projectId, among) {
      const state = load(projectId), paused = now(), waits = letter => waitsForManager(letter) && (!among || among.includes(letter.id));
      const stopped = new Set([...tasksOf(state.letters).filter(underWay).map(({ no }) => no), ...state.letters.filter(waits).flatMap(({ task }) => task ?? [])]);
      const stops = letter => !letter.paused && (letter.kind === 'task' ? stopped.has(letter.no) : letter.task === undefined && stopped.size > 0 && waits(letter));
      if (!state.letters.some(stops)) return;
      const next = { ...state, letters: state.letters.map(letter => stops(letter) ? { ...letter, paused } : letter) };
      states.set(projectId, next);
      store(projectId, next);
    },
    // What the one lead hears of them after a join, null where none is paused: `letters`, those on them nobody has read, go in it, as many as their pictures let.
    pausedNotice(projectId) {
      const state = load(projectId), tasks = withPauses(state.letters).filter(({ paused }) => paused), isPaused = isPausedIn(state.letters);
      if (!tasks.length) return null;
      const letters = oneNotice(waiting(projectId, 'manager').filter(isPaused));
      const { id } = state.letters.find(({ kind, no }) => kind === 'task' && no === tasks[0].no);
      return { key: `paused:${tasks.map(({ no, paused }) => `${no}@${paused}`).join(',')}`, letters, text: [joinedText(id, tasks), ...letters.map(letterText)].join('\n\n') };
    },
    paused: projectId => withPauses(load(projectId).letters).filter(({ paused }) => paused).map(({ no, title }) => ({ no, title })),
    // The turn that carries them has started. A failed save still counts in this run of the app: a live conversation gets no letter twice.
    // Each further call throws until the disk has it, so the host does not count the notice as told before.
    started(projectId, ids) {
      const taken = load(projectId).letters.filter(letter => letter.state === 'waiting' && ids.includes(letter.id));
      if (taken.length) take(projectId, taken.map(letter => letter.id));
      if (behind.has(projectId)) saveTaken(projectId);
    },
    // The turn that carried them has completed.
    dealt(projectId, ids) {
      const over = load(projectId).letters.filter(letter => isCutOff(letter) && ids.includes(letter.id));
      if (!over.length) return;
      take(projectId, over.map(letter => dealtMark(letter.id)));
      saveTaken(projectId);
    },
    // The owner spoke: what a turn that was cut off had carried waits again, but for `reading`, the ids in a turn that still runs.
    // Nothing is written: the file has them as not dealt with, and the next start reads them so.
    reopen(projectId, reading = []) {
      const state = load(projectId), again = letter => isCutOff(letter) && !reading.includes(letter.id);
      if (state.letters.some(again)) states.set(projectId, { ...state, letters: state.letters.map(letter => again(letter) ? waitsAgain(letter) : letter) });
    },
    // Whether the project has a file of letters: only one that had two positions does. Nothing is read.
    has: projectId => fs.existsSync(fileOf(projectId)),
    // Every letter still kept, waiting or delivered.
    all: projectId => [...load(projectId).letters],
    tasks: projectId => withPauses(load(projectId).letters).map(({ no, title, state, last, paused }) => ({ no, title, state, last, ...(paused && { paused: true }) })),
    // The same with their times, for the owner's list of the manager's work (app/manager-work.cjs). `unheard` stands on the last word of a task the manager
    // asks about while the owner has the Researcher stopped: nobody reads it before the owner speaks. A paused task has the state `paused`, since the Stop.
    timedTasks(projectId) {
      const { letters } = load(projectId), tasks = withPauses(letters);
      const isUnread = ({ no }) => letters.some(letter => letter.task === no && ASKS.includes(letter.kind) && (letter.state === 'waiting' || isCutOff(letter)));
      return tasks.map(({ paused, ...task }) => paused ? { ...task, state: 'paused', since: paused }
        : ASKS.includes(task.state) && isUnread(task) && isStopped(projectId) ? { ...task, last: { ...task.last, unheard: true } } : task);
    },
    knowStops(given) { isStopped = given; },
    // The numbers of the tasks whose letters to the manager a text carries.
    tasksIn(projectId, text) {
      const lines = new Set(text.split(/\r?\n/));
      return [...new Set(load(projectId).letters.filter(letter => letter.from === 'researcher' && letter.task !== undefined && lines.has(letterHead(letter))).map(({ task }) => task))];
    },
    // The numbers of the tasks the manager had under way at that time.
    underWayAt: (projectId, at) => tasksOf(load(projectId).letters.filter(letter => (letter.from === 'manager' ? letter.at : letter.deliveredAt ?? letter.at) <= at))
      .filter(underWay).map(({ no }) => no),
    // What the owner said on a task: with its handing over, then with each change.
    ownerWords: (projectId, no) => load(projectId).letters.filter(letter => letter.from === 'researcher' && letter.task === no)
      .flatMap(letter => letter.owner ?? []),
    // What the manager wrote and nobody has read is the Researcher's while there is one (`split`), and the one lead's after a join.
    handOver(projectId, split = false) {
      const state = load(projectId), to = split ? ROUTES.manager.to : 'manager';
      // A join closes the Researcher's conversation, and so cuts off a turn there.
      const moves = letter => letter.from === 'manager' && letter.to !== to && (letter.state === 'waiting' || isCutOff(letter));
      const moved = letter => ({ ...(isCutOff(letter) ? waitsAgain(letter) : letter), to });
      if (state.letters.some(moves)) store(projectId, { ...state, letters: state.letters.map(letter => moves(letter) ? moved(letter) : letter) });
    },
    // The file set aside because it could not be understood.
    damaged: projectId => load(projectId).damaged ?? null,
    noticeText,
    remove(projectId) {
      const file = fileOf(projectId), name = path.basename(file);
      states.delete(projectId);
      behind.delete(projectId);
      let names = [];
      try { names = fs.readdirSync(folder); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      for (const entry of names) if (entry.startsWith(name)) retryFileOperation(() => fs.rmSync(path.join(folder, entry), { force: true }));
    },
  };
}

// The task a start of the manager is for: the one it names, else the only one it has under way, else none.
const underWay = ({ state, paused }) => !paused && state !== 'waiting' && !ENDS.includes(state);
function taskFor(tasks, named) {
  if (tasks.some(({ no, paused }) => no === named && paused)) {
    refuse(`Task ${named} is paused by the owner's Stop: start nobody for it until a letter says that it goes on. Nothing was started.`);
  }
  if (named !== undefined) return tasks.some(({ no }) => no === named) ? named : refuse(`There is no task ${named}.`);
  const open = tasks.filter(underWay).map(({ no }) => no);
  return open.length > 1 ? refuse(`Several tasks are open: ${open.join(', ')}. Name one with ownerTask.`) : open[0];
}

const taskNames = tasks => tasks.map(({ no, title }) => `task ${no} "${title}"`).join(', ');
// Goes at the end of each notice of letters to the manager as long as the owner has tasks paused.
const pausedNote = tasks => tasks.length ? `\n\n[Agentrix] Paused by the owner's Stop: ${taskNames(tasks)}. Do not touch them: start nobody for them, and change, commit and `
  + 'release nothing of theirs, until a letter says that one goes on.' : '';

// The same for the one lead after a join. Worded as a wait's notice, which lead-runs.cjs isNoticeText reads back as Agentrix's own; id: of that form, a letter's.
const joinedText = (id, tasks) => `[Agentrix] Role wait ${id}: the Researcher and the Engineering Manager are one lead again, and these tasks are paused by the owner's Stop: `
  + `${taskNames(tasks).replaceAll('[Agentrix]', 'Agentrix')}. Start none until the owner says so.`;

// Main's answers to the letter tools. `lead` is the conversation the control connection is bound to (dispatch-registration.cjs):
// its position decides, never a field of the request. `report` hears what failed; the tool hears it in words. whyNotRunning: by project id, why its manager
// has no conversation, null while it has one or nothing failed. isBeforeStop: whether the Researcher has read no word of the owner's from after the last stop
// of the manager.
function createLetterDesk({ letters, deliverLetters, stopPosition, isBeforeStop = () => false, whyNotRunning = () => null, report = () => {} }) {
  const deliver = async projectId => { try { await deliverLetters(projectId); } catch (error) { report(error); } };
  const kept = projectId => {
    const file = letters.damaged(projectId);
    return file && { warning: `Earlier letters could not be read, and their tasks are missing here. The file is kept: ${file}. Tell the owner.` };
  };
  // What the Researcher needs to resume one.
  const paused = projectId => {
    const tasks = letters.paused(projectId);
    return tasks.length > 0 && { paused: `The owner's Stop paused ${taskNames(tasks)}. The Engineering Manager leaves them alone, and what you write on one with tell_manager waits with it. `
      + 'Only when the owner says that one goes on, call hand_over in that turn with its number as task: their words resume it. They can also press Continue at it in the work list.' };
  };
  const answer = (run, position, words) => async (lead, payload) => {
    try {
      if (!lead.position) refuse('This project has one lead: there is no Researcher or Engineering Manager to write to.');
      if (position && lead.position !== position) refuse(words);
      return await run(lead, payload, lead.project.id);
    } catch (error) {
      if (!error.refusal) report(error);
      return { refused: error.refusal ?? 'The letters of this project cannot be used right now. Nothing was done.' };
    }
  };
  return {
    send: answer(({ position, turn }, { kind, title, text = '', task, first, result }, projectId) => {
      const hands = ['task', 'change'].includes(kind), current = hands ? turn() : null;
      // An automatic turn still names the owner's latest message, which an earlier letter may have carried.
      const owner = current?.state === 'owner' ? current.inputs : [];
      if (!text.trim() && !owner.length) refuse(hands ? 'This turn has no words of the owner: write the task in note.' : 'A letter needs a text.');
      const letter = letters.add(projectId, { from: position, to: ROUTES[position].to, kind, title, text, task, first, result, owner,
        ...(hands && { stale: isBeforeStop(projectId) }) });
      const waits = hands && letters.paused(projectId).some(({ no }) => no === letter.task);
      void deliver(projectId);
      return { saved: true, ...(letter.task !== undefined && { task: letter.task }), ...(letter.resumes && { resumed: true }),
        ...(waits && { waits: `Nobody works on it: no word of the owner since the last stop asks for task ${letter.task}, so it waits, paused. Tell the owner.` }),
        ...(position === 'researcher' && paused(projectId)), ...kept(projectId) };
    }),
    stop: answer(async (_lead, { reason }, projectId) => {
      const { stopped, members, failed, kept: saved, turnFailed } = await stopPosition(projectId, 'manager', reason);
      const note = [turnFailed && 'Its own turn could not be stopped: try again.',
        failed.length && `Still running, as they could not be stopped: ${failed.map(title => `"${title}"`).join(', ')}. Tell the owner.`,
        !saved && 'The stop could not be saved: after a restart of the app the Engineering Manager may go on. Tell the owner.'].filter(Boolean).join(' ');
      // The stop is kept all the same: what waits does not wake it.
      const idle = !stopped && !members && !note && 'Neither the Engineering Manager nor a member of its was working. Letters that wait do not wake it now.';
      return { stopped: stopped || members > 0, membersStopped: members, ...(idle && { reason: idle }), ...(note && { note }) };
    }, 'researcher', 'Only the Researcher stops the Engineering Manager.'),
    // A finished task whose change the manager has not read yet reads done: the Researcher hears that it goes on.
    status: answer(async ({ members }, _payload, projectId) => {
      const waits = new Set(letters.waiting(projectId, 'manager').map(({ task }) => task));
      const tasks = letters.tasks(projectId).map(task => ENDS.includes(task.state) && waits.has(task.no) ? { ...task, unread: 'The Engineering Manager has not read your last letter on it yet.' } : task);
      const reason = whyNotRunning(projectId);
      const notRunning = reason && `The Engineering Manager is not running, so no waiting task begins: ${oneLine(reason)} Tell the owner. Their next words try the start again.`;
      return { tasks, members: await members(), ...(notRunning && { notRunning }), ...paused(projectId), ...kept(projectId) };
    },
      'researcher', 'Only the Researcher reads the status of the Engineering Manager.'),
    words: answer((_lead, { task }, projectId) => {
      const no = taskFor(letters.tasks(projectId), task) ?? refuse('No task is open. Name one with ownerTask, or write the task in brief.');
      const inputs = letters.ownerWords(projectId, no);
      if (!inputs.length) refuse(`Task ${no} holds no words of the owner: write the task in brief.`);
      return { inputs, task: no };
    }, 'manager', 'Only the Engineering Manager hands on the owner\'s words of a task letter.'),
    task: answer((_lead, { task }, projectId) => ({ task: taskFor(letters.tasks(projectId), task) }),
      'manager', 'Only the Engineering Manager works on the tasks.'),
  };
}

module.exports = { createLetters, createLetterDesk, letterName, noticeText, noticeImages, oneNotice, pausedNote };
