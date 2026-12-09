// xterm sends protocol replies through onData too. Cursor positions, device
// attributes, focus reports and color replies do not mean the user typed a
// command at the PowerShell prompt. They must still be forwarded to the PTY.
const reply = /^(?:\x1b\[[?>]?[\d;]*(?:R|c|n|t)|\x1b\[[IO]|\x1b\](?:4;\d+|1[012]);rgb:[0-9a-fA-F/]+(?:\x07|\x1b\\)|\x1bP[01]\+r[^\x1b]*\x1b\\)+$/;

function isTerminalResponse(data) {
  return data === '' || reply.test(data);
}

// Each shell event uses its own pipe connection. A later connection can be
// delivered first, so startup must never overwrite a newer prompt-ready event.
// A native session has no shell, so a late report that still carries its key is never its own. open-view is the SSH
// terminal's typed `agentrix`.
function acceptShellEvent(session, event) {
  if (session.nativeStructured || !['shell-ready', 'shell-prompt', 'open-view'].includes(event.type)) return false;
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

// PowerShell asks the terminal where the cursor is (ESC[6n) as it starts and as it draws a prompt, and drops
// keys that arrive before the answer. The window gives the answer; on a busy machine it can come after the
// first keys of a command typed or restored at once, and "codex" arrived as "odex". So input other than an
// answer waits while a question is open, at most a moment, and then goes in order.
const QUESTION = /\x1b\[\??6n/g, ANSWER = /\x1b\[\??\d+;\d+R/g;
class InputGate {
  constructor(write, { now = Date.now, wait = 1500, settle = 150, patience = 8000, stale = 350, shellOwnsInput = () => true } = {}) {
    Object.assign(this, { write, now, wait, settle, patience, stale, shellOwnsInput });
    this.questions = []; this.askedAt = 0; this.held = []; this.timer = null; this.expecting = false; this.settling = false;
  }
  // Questions still awaited. One given up on (timed out, or typed past) stays queued, so its late answer is
  // still matched to it and dropped rather than taken for the answer to a newer question.
  get open() { return this.questions.filter(question => !question.expired).length; }
  expire() { for (const question of this.questions) question.expired = true; }
  // What the shell printed.
  output(data) {
    const asked = String(data).match(QUESTION)?.length || 0;
    if (!asked) return;
    const now = this.now();
    this.questions = this.questions.filter(question => now - question.at <= 30000);
    for (let i = 0; i < asked; i++) this.questions.push({ at: now, expired: false });
    this.askedAt = now; this.expecting = false;
    // A restored command has no one waiting on it, so it gives a busy window (many terminals starting at once)
    // longer to answer than typed keys do.
    if (this.held.length) this.arm(this.settling ? this.patience : this.wait);
  }
  // What goes to the shell: keys, pasted text, or the window's answers.
  input(data) {
    if (isTerminalResponse(data)) {
      let answers = 0;
      const forwarded = data.replace(ANSWER, answer => {
        const question = this.questions.shift();
        answers++;
        // ConPTY stops waiting after ~500 ms, counted from before the question reached us; a late answer reaches
        // the prompt as keys and eats the next letter ("laude"). Dropping one it still wanted costs at most that
        // wait, so the cut-off is kept well under it. Codex's TUI waits longer and still needs its answer.
        if (question && this.shellOwnsInput() && (question.expired || this.now() - question.at > this.stale)) return '';
        return answer;
      });
      if (forwarded || !data) this.write(forwarded);
      if (answers && !this.open) this.answered();
      return;
    }
    if (this.held.length || (this.open && this.now() - this.askedAt < this.wait)) { this.held.push(data); if (!this.timer) this.arm(Math.max(0, this.askedAt + this.wait - this.now())); return; }
    this.expire(); this.write(data);
  }
  // A command restored at a new prompt. The prompt event is sent before PowerShell draws the prompt and asks,
  // so there is no question to wait behind yet, and "claude" arrived as "laude". The command waits for the
  // question to be asked (at most wait, for a shell that never asks) and answered (at most patience), and a
  // moment more in case another question follows.
  afterPrompt(data) {
    this.held.push(data); this.settling = true;
    if (!this.open) this.expecting = true;
    this.arm(this.open ? this.patience : this.wait);
  }
  answered() {
    if (this.expecting || !this.held.length) return;
    if (this.settling) { this.settling = false; this.arm(this.settle); } else this.release();
  }
  release() { clearTimeout(this.timer); this.timer = null; this.expecting = this.settling = false; const held = this.held; this.held = []; for (const data of held) this.write(data); }
  // An answer that never comes (no window showing the terminal yet) does not hold input for longer than wait.
  arm(delay) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; this.expire(); this.release(); }, delay);
    this.timer.unref?.();
  }
  dispose() { clearTimeout(this.timer); this.timer = null; this.questions.length = 0; this.held = []; this.expecting = this.settling = false; }
}

module.exports = { isTerminalResponse, acceptShellEvent, PromptMarkers, PROMPT_MARKER, InputGate };
