// xterm sends protocol replies through onData too. Cursor positions, device
// attributes, focus reports and color replies do not mean the user typed a
// command at the PowerShell prompt. They must still be forwarded to the PTY.
const reply = /^(?:\x1b\[[?>]?[\d;]*(?:R|c|n|t|\$y)|\x1b\[[IO]|\x1b\](?:4;\d+|1[012]);rgb:[0-9a-fA-F/]+(?:\x07|\x1b\\)|\x1bP[01][+$]r[^\x1b]*\x1b\\)+$/;

function isTerminalResponse(data) {
  return data === '' || reply.test(data);
}

// Each shell event uses its own pipe connection. A later connection can be
// delivered first, so startup must never overwrite a newer prompt-ready event.
// A native session has no shell, so a late report that still carries its key is never its own. A shell that has ended
// reports nothing more either: what it had sent before can still arrive. open-view is the SSH terminal's typed `agentrix`.
function acceptShellEvent(session, event) {
  if (session.nativeStructured || session.status === 'exited' || !['shell-ready', 'shell-prompt', 'open-view'].includes(event.type)) return false;
  if (!Number.isSafeInteger(event.sequence) || event.sequence <= (session.lastShellEventSequence || 0)) return false;
  session.lastShellEventSequence = event.sequence;
  return true;
}

// Command Prompt has no prompt hook, so its PROMPT prints an invisible OSC marker before each
// prompt: ESC ] 6973;Agentrix;prompt;<current directory> ESC \  (see integration/bootstrap.cmd).
// Output arrives in arbitrary chunks, so a marker split across chunks is held until it completes.
const PROMPT_MARKER = '\x1b]6973;Agentrix;prompt;';
class PromptMarkers {
  constructor() { this.tail = ''; }
  write(data) {
    const text = this.tail + data, found = [];
    let from = 0;
    for (;;) {
      const start = text.indexOf(PROMPT_MARKER, from);
      if (start < 0) { this.tail = ''; break; }
      const body = start + PROMPT_MARKER.length;
      const end = text.slice(body).search(/\x1b\\|\x07/);
      if (end < 0) { this.tail = text.length - start > 8192 ? '' : text.slice(start); break; }
      found.push(text.slice(body, body + end));
      from = body + end + 1;
    }
    // A partial marker prefix at the very end (e.g. "\x1b]69") is kept for the next chunk.
    if (!this.tail) for (let length = Math.min(PROMPT_MARKER.length - 1, text.length); length > 0; length--) {
      if (PROMPT_MARKER.startsWith(text.slice(-length))) { this.tail = text.slice(-length); break; }
    }
    return found;
  }
}

// Follow xterm's EscapeSequenceParser across PTY reads. Keep only the fields its CSI
// handlers use, never an unbounded tail of text from an incomplete sequence.
class CsiQueries {
  state = '';
  params = [];

  write(data, report) {
    if (!this.state && !data.includes('\x1b') && !data.includes('\x9b')) return;
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      // xterm's decoder drops a byte order mark before its parser sees it.
      if (ch === '\uFEFF') continue;
      if (ch === '\x1b') { this.state = 'escape'; continue; }
      if (ch === '\x9b' || (this.state === 'escape' && ch === '[')) {
        this.state = 'entry';
        this.prefix = this.intermediate = '';
        this.params.length = 1; this.params[0] = 0;
        this.skipDigits = false;
        continue;
      }
      if (!this.state) continue;
      // C0 controls and DEL leave parsing in place except for ESC, CAN and SUB.
      if (ch === '\x7f' || (ch < ' ' && ch !== '\x18' && ch !== '\x1a')) continue;
      if (this.state === 'escape' || ch < ' ' || ch > '~') this.state = '';
      else if (ch >= '@') {
        this.state = '';
        this.dispatch(ch, i + 1, report);
      } else if (ch < '0') {
        if (this.intermediate) this.state = ''; // No reply handler has two intermediates.
        else this.intermediate = ch;
      } else if (this.intermediate || (ch >= '<' && this.state !== 'entry')) this.state = '';
      else {
        this.state = 'params';
        if (ch >= '<') this.prefix = ch;
        else if (ch === ';') {
          this.skipDigits = this.params.length === 32; // xterm's Params limit
          if (!this.skipDigits) this.params.push(0);
        } else if (ch === ':') this.skipDigits = true; // subparameters are separate
        else if (!this.skipDigits) {
          const last = this.params.length - 1;
          this.params[last] = Math.min(0x7fffffff, this.params[last] * 10 + Number(ch));
        }
      }
    }
  }

  // InputHandler uses the first parameter even if more follow. DECSET instead
  // requests a focus report for every occurrence of mode 1004.
  dispatch(final, end, report) {
    const { prefix, intermediate, params } = this, first = params[0];
    if (intermediate) {
      if (intermediate === '$' && final === 'p' && (!prefix || prefix === '?')) report('mode', end);
    } else if (final === 'n') {
      if (first === 6 && (!prefix || prefix === '?')) report('cursor', end);
      if (first === 5 && !prefix) report('status', end);
    } else if (final === 'c' && first === 0 && (!prefix || prefix === '>')) report('attributes', end);
    else if (final === 'h' && prefix === '?') {
      for (const mode of params) if (mode === 1004) report('focus', end);
    }
  }
}

// xterm parses the first snapshot as one write. Match each cursor reply in order to the read that
// completed its query, using only the retained text, including the alternate forms xterm accepts.
function snapshotCursorDeadlines(data, chunks, deadlines, holdUntil) {
  const cursors = [];
  let index = 0, end = chunks[0]?.length ?? 0, until = 0;
  new CsiQueries().write(data, (kind, offset) => {
    if (kind !== 'cursor') return;
    while (end < offset) end += chunks[++index].length;
    const deadline = deadlines?.[index];
    cursors.push(deadline);
    if (deadline > until) until = deadline;
  });
  // One parse receipt covers the snapshot, but each reply keeps its own original deadline.
  if (until) holdUntil?.(until);
  return cursors.values();
}

// PowerShell asks for the cursor position while drawing a prompt and drops keys
// that arrive before the answer. Hold those keys briefly, in order, until parsing finishes.
const CURSOR_POSITION = /\x1b\[\??\d+;\d+R/g;
// write: sends data to the shell; false, or an error, when the shell did not take it.
class InputGate {
  constructor(write, { now = Date.now, wait = 1500, settle = 150, patience = 8000, stale = 350, shellOwnsInput = () => true, hasView = () => true, report } = {}) {
    Object.assign(this, { write, now, wait, settle, patience, stale, shellOwnsInput, hasView, report });
    this.waits = new Map(); this.held = []; this.timer = null; this.due = Infinity; this.prompt = null;
    this.queries = new CsiQueries(); this.ackSeq = null;
  }
  get open() { return this.waits.size; }
  get pendingTyping() { return this.held.some(item => item.onWritten); }
  get keyWait() { return this.shellOwnsInput() ? Math.min(this.wait, this.stale + 1) : this.wait; }
  disconnect() {
    this.waits.clear(); this.prompt = null;
    this.advance();
  }
  // PTY reads can split a query or share one packet. Start holding keys on the read, before the flush.
  output(data, seq) {
    let cursor = false;
    this.queries.write(data, kind => { if (kind === 'cursor') cursor = true; });
    // Before the first attach, date the output without holding keys for an absent view.
    if (!this.hasView()) return this.now() + this.keyWait;
    const now = this.now();
    this.advance(now);
    if (seq !== this.ackSeq && cursor) this.waitForCursor(seq, now + this.keyWait, now);
  }
  waitForCursor(seq, until, now = this.now()) {
    if (until <= now) return;
    this.ackSeq = seq;
    this.waits.set(seq, { at: now, until });
    // Once keys follow a restored command, only its first missing prompt query can still join the wait.
    const prompt = this.prompt;
    if (prompt && (prompt.limit === Infinity || (prompt.settle && prompt.through === undefined))) {
      prompt.through = seq;
      prompt.until = prompt.settle ? now + this.patience : until;
    }
    this.arm(now);
  }
  parsed(seq) { this.advance(this.now(), seq); }
  // Keys return the immediate write result, or undefined while held. Only a held write needs a later receipt.
  input(data, packet, snapshot, onWritten) {
    const now = this.now();
    this.advance(now);
    // Ctrl+F3 and pasted text can look exactly like replies. Only a validated reply has a packet.
    if (packet) {
      // A late cursor report reaches the prompt as keys. Startup queries have no live packet receipt.
      let forwarded = data;
      if (snapshot) forwarded = data.replace(CURSOR_POSITION, position => now < snapshot.next().value ? position : '');
      else if (packet.needsAck && !this.waits.has(packet.seq)) forwarded = data.replace(CURSOR_POSITION, '');
      if (forwarded || !data) this.write(forwarded);
      return;
    }
    if (!this.held.length && !this.open) return this.write(data) !== false;
    // Sequence numbers increase in output order. No packet after this point can delay these keys.
    this.held.push({ data, through: this.ackSeq, onWritten });
    if (this.prompt) {
      this.prompt.limit = Math.min(this.prompt.limit, now + (this.open ? this.keyWait : this.wait));
      this.arm(now);
    }
  }
  // Text still on its way has its place among the keys already, and what is typed after it waits behind it, limit ms at most. The
  // place ends once, and over hears how: true when the shell took the text, else false, with the error drop was given.
  reserve(limit, over) {
    const now = this.now();
    this.advance(now);
    const place = { until: now + limit, over };
    this.held.push(place);
    this.arm(now);
    return place;
  }
  // The text has come. false: the shell did not take it. One that still waits for the cursor can end so later.
  fill(place, data, onWritten) {
    Object.assign(place, { data, through: this.ackSeq, onWritten });
    this.advance();
    return !place.lost;
  }
  // The text will not come. What was typed behind it waits only for the cursor questions asked by now.
  drop(place, error) {
    if (!this.held.includes(place)) return;
    this.lose(place, this.ackSeq, error);
    this.advance();
  }
  lose(place, through, error) {
    const index = this.held.indexOf(place);
    this.held.splice(index, 1);
    for (const key of this.held.slice(index)) {
      if (key.over) break;
      key.through = through;
    }
    this.end(place, false, error);
  }
  end(place, taken, error) {
    place.lost = !taken;
    place.over(taken, error);
  }
  // A command restored at a new prompt. The prompt event is sent before PowerShell draws the prompt and asks,
  // so there is no question to wait behind yet, and "claude" arrived as "laude". The command waits for the
  // question to be asked (at most wait, for a shell that never asks) and answered (at most patience), and a
  // moment more in case another question follows.
  afterPrompt(data) {
    const now = this.now();
    this.advance(now);
    this.held.push({ data, restored: true });
    this.prompt = {
      through: this.open ? this.ackSeq : undefined, until: now + (this.open ? this.patience : this.wait),
      limit: this.prompt?.limit ?? Infinity, settle: true,
    };
    this.arm(now);
  }
  advance(now = this.now(), parsed) {
    if (parsed !== undefined) this.waits.delete(parsed);
    // Each preceding packet expires by the key's deadline, even if input changes hands meanwhile.
    for (const [seq, wait] of this.waits) {
      wait.until = Math.min(wait.until, wait.at + this.keyWait);
      if (wait.until <= now) this.waits.delete(seq);
    }
    const first = this.waits.keys().next().value ?? Infinity;
    const prompt = this.prompt;
    if (prompt && now >= Math.min(prompt.until, prompt.limit)) this.prompt = null;
    else if (prompt?.through !== undefined && prompt.through < first) {
      if (!prompt.settle) this.prompt = null;
      else { prompt.settle = false; prompt.through = undefined; prompt.until = now + this.settle; }
    }
    this.release(now, first);
  }
  // Writes what no longer waits. A write takes time, so the clock is read again before each: a text out of time by then is over, and
  // what was typed behind it goes now, whatever the shell has asked meanwhile.
  // Each goes on its own: one the shell did not take costs nothing behind it. The owner hears of a failed text where it was pasted
  // or spoken, so an error is reported, once, only when keys alone met it.
  release(now, first) {
    let fault, told = false;
    for (;; now = this.now()) {
      for (const place of this.held.filter(item => item.until <= now)) this.lose(place, null);
      const item = this.held[0];
      if (!item || item.data === undefined || (item.restored ? this.prompt : item.through >= first)) break;
      this.held.shift();
      let taken = false;
      try { taken = this.write(item.data) !== false; }
      catch (error) { if (item.over) told = true; else fault ??= error; }
      if (item.over) this.end(item, taken);
      if (taken) {
        try { item.onWritten?.(); }
        catch (error) { fault ??= error; }
      }
    }
    this.arm(now);
    if (!fault || told) return;
    if (!this.report) throw fault;
    this.report(fault);
  }
  // Only the oldest outstanding packet can block the head of the queue, and the oldest text runs out of time first. A restored
  // command can wait longer for startup, bounded by the first keys queued behind it.
  arm(now) {
    const asked = this.held[0]?.restored ? Math.min(this.prompt.until, this.prompt.limit) : this.waits.values().next().value?.until;
    const due = Math.min(asked ?? Infinity, this.held.find(item => item.over)?.until ?? Infinity);
    if (this.due === due) return;
    clearTimeout(this.timer);
    this.due = due;
    if (due === Infinity) { this.timer = null; return; }
    this.timer = setTimeout(() => this.advance(Math.max(due, this.now())), due - now);
    this.timer.unref?.();
  }
  // The shell is gone, and with it every text and key still held.
  dispose() {
    const { held } = this;
    this.held = []; this.queries = new CsiQueries(); this.ackSeq = null;
    this.disconnect();
    for (const item of held) if (item.over) this.end(item, false);
  }
}

module.exports = { isTerminalResponse, acceptShellEvent, PromptMarkers, PROMPT_MARKER, InputGate, CsiQueries, snapshotCursorDeadlines };
