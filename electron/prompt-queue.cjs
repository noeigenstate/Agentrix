// The prompts a user has sent an agent and it has not finished yet, for the activity overview: the ones it is
// working on, then the ones waiting their turn. Kept in memory only, never written to disk.
//
// A prompt enters when it is submitted in the terminal (queued), is taken up when the agent's own record shows
// the message (working), and leaves when the round that worked on it ends. The record is what counts: typed
// text can differ from what was sent (a line recalled from history, edited with the arrow keys), so a message
// the record shows takes the oldest waiting prompt and replaces its text.
//
// An item keeps the original text for its hover and a sentence computed when it arrives.
// A line that is a slash command or shell mode is not a prompt; a heading, a path or several lines are.
const isTypedCommand = text => /^(?:\/[^\s/]+(?:\s|$)|!)/.test(text) && !/[\r\n]/.test(text);
// Main records session identities locally. This remains pure in-memory state:
// no CLI flags, prompt matching, filesystem access or process launch here.
const claudeSources = new Map();
function rememberClaudeSource(id, owner) {
  if (typeof id === 'string' && /^[\w-]{1,100}$/.test(id) && ['gui', 'dispatch'].includes(owner)) claudeSources.set(id, owner);
}
const claudeSessionSource = record => claudeSources.get(record.sessionId || record.session_id) || null;
const FOLLOW_UP = /^(继续|接着|继续吧|继续执行|好的?|可以|行|嗯|是的?|对|go on|continue|keep going|ok(ay)?|yes|y|proceed)[。.!！\s]*$/i;
const clean = text => String(text || '').replace(/\s+/g, ' ').trim();
// The input transports a person's prompt can arrive by. Any other prompt source is a CLI's own input.
// Claude Code writes 'typed' for a prompt the person typed at its input.
const HUMAN_SOURCES = ['human', 'user', 'typed', 'queued', 'interactive', 'sdk'];

const MACHINE_TAGS = 'task-notification|agent-message|teammate[_-]message|subagent[_-](?:message|notification)|system-reminder'
  + '|local-command-(?:caveat|stdout|stderr)|environment_context|user_instructions|system_instructions|developer_instructions'
  + '|user-prompt-submit-hook|send_user_message_question_reply|turn_aborted|tool[_-](?:result|response)'
  + '|scheduled-task|cron-trigger|scheduled-prompt|wake-up';
const MACHINE = new RegExp(`^\\s*(?:<(?:${MACHINE_TAGS})\\b|#\\s*AGENTS\\.md instructions\\b|\\[Subagent hand-back\\])`, 'i');
const messageText = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(block => typeof block?.text === 'string').map(block => block.text).join('\n') : '';
// What a message of pictures alone is called: the CLIs write one mark per picture where its words would be.
// They number pictures across the session, so only the count identifies the message.
const pictureMarks = count => Array.from({ length: count }, (_, index) => `[Image #${index + 1}]`).join(' ');
const PICTURE_ONLY = pictureMarks(1);
// Match the complete prompt, not its bounded display/summary. The CLIs expand pasted tags and image marks.
// Marks alone compare as the picture-only prompt with that many pictures.
const promptKey = content => {
  const text = messageText(content), marks = text.match(/\[Image #\d+\]/g)?.length;
  return clean(text.replace(/<\/?pasted_content\b[^>]*>\n?/g, '').replace(/\[Image #\d+\]\s?/g, ''))
    || (marks ? pictureMarks(marks) : clean(text));
};
// The reset enqueue has no provenance; Claude marks only its later user-role receipt as automatic.
const USAGE_RESET = 'Your claude.ai usage limit has reset. Continue the task you were working on when the limit was reached; do not repeat work that is already complete.';
const ownMessage = text => clean(text) === USAGE_RESET || /^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/.test(text) || text.trimStart().startsWith('This session is being continued from a previous conversation');
const promptCommand = text => /^\s*<command-name>\s*(\/[^<\s]+)\s*<\/command-name>/.exec(text)?.[1] || /^\s*(\/[\w:-]+)(?=\s|$)/.exec(text)?.[1] || '';
const omitPath = text => text.endsWith('.') ? ' .' : ' ';

// Both CLIs use the user role for bookkeeping too. Check provenance before cleaning away its identifying tags.
function promptText(content, record = {}) {
  // SDK is the owner's input transport, not an automatic turn. All injection checks still apply.
  const source = claudeSessionSource(record);
  const sdkInput = record.turnOrigin === 'sdk' && record.promptSource === 'sdk' && (source === 'gui' || record.entrypoint === 'agentrix-sdk');
  // isSynthetic: what the Agent SDK's stream calls a user-role message the CLI added itself, such as the size note it writes
  // beside a picture the model read; the transcript calls the same record isMeta.
  if (source === 'dispatch' || record.isMeta || record.is_meta || record.isSynthetic || record.isSidechain || record.parent_tool_use_id || record.isCompactSummary || record.isVisibleInTranscriptOnly || record.queueTranscriptOnly
    || record.promptSource && !HUMAN_SOURCES.includes(record.promptSource) || record.promptSource === 'sdk' && !sdkInput
    || record.origin?.kind && record.origin.kind !== 'human'
    || record.turnOrigin && record.turnOrigin !== 'human' && !sdkInput || record.humanTurn === false
    || record.commandMode && record.commandMode !== 'prompt') return null;
  if (Array.isArray(content) && content.some(block => ['tool_result', 'tool_use', 'function_call_output'].includes(block?.type))) return null;
  // Host shell results accompany a streamed owner prompt as separate text blocks.
  // Keep them as model context, never as the owner's prompt, title or completion input.
  const ownerContent = Array.isArray(content) ? content.filter(block => !(block?.type === 'text'
    && (/^<bash-input>[\s\S]*<\/bash-input>\s*$/.test(block.text)
      || /^<bash-stdout>[\s\S]*<\/bash-stdout><bash-stderr>[\s\S]*<\/bash-stderr>\s*$/.test(block.text)
      || /^(?:<bash-input>[\s\S]*?<\/bash-input>\n<bash-stdout>[\s\S]*?<\/bash-stdout><bash-stderr>[\s\S]*?<\/bash-stderr>\n)+$/.test(block.text)))) : content;
  const text = messageText(ownerContent);
  if (MACHINE.test(text) || ownMessage(text)) return null;
  if (text.trim()) return text;
  if (!Array.isArray(content)) return null;
  const pictures = content.filter(block => ['image', 'input_image'].includes(block?.type)).length;
  if (pictures) return pictureMarks(pictures);
  return content.some(block => ['file', 'input_file'].includes(block?.type)) ? '[File]' : null;
}

// The notes of attached files and of a video that end a message (src/shared/message-notes.ts) are none of the owner's words.
const NOTES = /(?:^|\n\n)(?:\[Attached files\. Open each one at its path\.\](?=\r?\n|$)|\[Video "(?:[^"\\\n]|\\.)*", [\d.]+ s, \d+x\d+\](?=\r?\n|$))[^]*$/;

// Markdown's marks around words, never those within a name or a sum (user_id, 2*3*4); a name in underscores (__init__) keeps them. Marks within marks go in a second pass,
// and so does a mark whose other half was cut off with the words before.
const EMPHASIS = /(?<![\w*~])(\*{1,3}|_{1,3}|~~)(?=\S)(.+?)(?<=\S)\1(?![\w*~])/g, HALF_PAIR = /(?<!\w)(?:\*\*|~~)|(?:\*\*|~~)(?!\w)/g;
const unmarked = (whole, mark, words) => mark === '__' && /^\w+$/.test(words) ? whole : words;
function promptSummary(prompt, { spoken = false, maxChars = spoken ? 28 : 60, maxWords = spoken ? 12 : Infinity, keepFollowUp = false } = {}) {
  const original = promptText(prompt);
  if (original === null) return '';
  let text = promptCommand(original) || original
    .replace(NOTES, ' ')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, ' ')
    .replace(/<[a-z][\w:.-]*\b[^>]*\/>/gi, ' ')
    .replace(/<([a-z][\w:.-]*)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<pasted_content\b[^>]*>[\s\S]*$/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[(?:Image|File|Attachment|Pasted (?:text|Content))[^\]]*\]/gi, ' ')
    .replace(/(?:https?:\/\/|file:\/\/\/)\S+/gi, omitPath)
    .replace(/["'](?:[a-z]:[\\/]|\/|\.{1,2}[\\/])[^"'\r\n]*["']/gi, ' ')
    .replace(/(?:[a-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/]|[\w@.-]+[\\/])[^\s<>"'。！？!?，,；;]+/gi, omitPath)
    .replace(/\b[\w.-]+\.(?:png|jpe?g|gif|webp|svg|bmp|heic|pdf|txt|md|tsx?|jsx?|[cm]js|json|py|go|rs|csv|docx?|xlsx?|zip|log|ya?ml|html?|css|sh|ps1)\b/gi, ' ')
    .replace(EMPHASIS, unmarked).replace(EMPHASIS, unmarked).replace(HALF_PAIR, '')
    .replace(/^\s*(?:[-*>#]+|\d+[.)、])\s*/gm, '')
    .replace(/`/g, '')
    .trim().split(/\r?\n|(?<=[。！？!?；;])|(?<=\.)(?=\s|$)/u)[0].replace(/\s+/g, ' ').replace(/\s+([。！？.!?])/g, '$1').trim().replace(/^[。！？.!?]+$/, '');
  const phrase = text.replace(/[，,：:、\s。！？!?；;.]+$/u, '');
  if (!keepFollowUp && FOLLOW_UP.test(phrase)) return '';
  if (spoken) text = phrase;
  if (text) {
    if (!/[一-鿿]/.test(text) && Number.isFinite(maxWords)) {
      const words = text.split(' ');
      return words.length > maxWords ? `${words.slice(0, maxWords).join(' ').replace(/[,;:]+$/, '')}…` : text;
    }
    const chars = [...text];
    // Cards count the ellipsis within their limit; spoken names keep the legacy phrase budget.
    return chars.length > maxChars ? `${chars.slice(0, spoken ? maxChars : maxChars - 1).join('').replace(/[，,：:、\s]+$/u, '')}…` : text;
  }
  if (/\[Image|<image\b|!\[|\.(?:png|jpe?g|gif|webp|svg|bmp|heic)\b/i.test(original)) return '（图片）';
  if (/<pasted_content\b|\[Pasted /i.test(original)) return '（粘贴的内容）';
  if (/```|~~~/.test(original)) return '（代码）';
  return original.startsWith('[Video "') ? '（视频）' : '（附件）';
}

class PromptQueue {
  // grace: how long a submission may wait to be taken up when nothing else is running (a line that was
  // an answer to a question, not a prompt, never is).
  // titleOf reads a reply's closing summary; it is handed in, as SSH servers get this file alone.
  constructor(changed = () => {}, { now = Date.now, grace = 20000, titleOf = () => '' } = {}) {
    this.changed = changed; this.now = now; this.grace = grace; this.titleOf = titleOf;
    this.items = []; this.seen = new Set(); this.count = 0; this.timer = null; this.finishedAt = -Infinity;
    this.task = null; this.lastReply = null;
  }
  list() { this.prune(); return this.items.map(({ id, text, summary, state, at }) => ({ id, text, summary, state, at })); }
  reset() { clearTimeout(this.timer); this.timer = null; this.seen.clear(); this.finishedAt = -Infinity; this.lastReply = null; const changed = this.items.length || this.task; this.items = []; this.task = null; if (changed) this.changed(); }
  // Typed in the terminal. While the agent works it waits for its turn; otherwise it should start at once.
  submit(text, working, at = this.now()) {
    const value = promptText(text);
    if (value === null || isTypedCommand(value.trim())) return;
    this.items.push({ id: `p${++this.count}`, text: value, summary: promptSummary(value, { keepFollowUp: true }), state: 'queued', at, expires: working ? Infinity : at + this.grace });
    this.schedule(); this.changed();
  }
  // The transcript confirms acceptance. Recorded work waits for its own receipt, without the unrecorded grace.
  enqueue(text, at, id) {
    const value = promptText(text);
    if (value === null || isTypedCommand(value.trim()) || !id || this.seen.has(id) || this.items.some(item => item.recordId === id)) return;
    const key = promptKey(value);
    const item = this.items.find(item => item.state === 'queued' && !item.recordId && item.at <= at + 500 && promptKey(item.text) === key);
    if (item) Object.assign(item, { recordId: id, expires: Infinity });
    else this.items.push({ id: `p${++this.count}`, recordId: id, text: value, summary: promptSummary(value, { keepFollowUp: true }), state: 'queued', at, expires: Infinity });
    this.schedule(); this.changed();
  }
  deliver(id) {
    const item = id && this.items.find(item => item.recordId === id && item.state === 'queued');
    if (!item) return false;
    item.state = 'delivered';
    this.changed();
    return true;
  }
  // The agent's record shows a message it received; id makes a record read twice count once.
  // Return its confirmed input time, preserving a submission handled after the record's timestamp.
  start(text, at = this.now(), id = '', localCommand = false) {
    const value = promptText(text);
    if (value === null || (id && this.seen.has(id))) return;
    if (id) { this.seen.add(id); if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value); }
    // Local slash commands have a readable name but no model round, and cannot take up queued work.
    if (localCommand) {
      if (!this.items.length && at >= (this.task?.at || 0)) {
        const summary = promptSummary(value);
        this.task = { text: value, title: value, summary, requestSummary: summary, at, endedAt: at }; this.lastReply = null; this.changed();
      }
      return;
    }
    const waiting = this.items.filter(item => item.state !== 'working' && (item.recordId ? item.recordId === id : item.at <= at + 500)), key = promptKey(value);
    const item = waiting.find(candidate => id && candidate.recordId === id) || waiting.find(candidate => promptKey(candidate.text) === key) || waiting[0];
    const inputAt = Math.max(at, item?.at || 0);
    const summary = promptSummary(value);
    if (!this.task || at >= this.task.at) {
      // A bare continuation starts a round but keeps the work named by the preceding request or delivery.
      const requestSummary = summary || this.task?.summary || '', title = summary ? value : this.task?.title || '';
      const endedAt = at <= this.finishedAt ? this.finishedAt : null;
      this.task = { id, text: title, title, summary: requestSummary, requestSummary, at, endedAt };
      // Only an unassigned reply within this round's window can belong to it; overwriting a prior task drops its reply.
      const claim = this.lastReply && !this.lastReply.task && this.lastReply.at >= at && (endedAt === null || this.lastReply.at <= endedAt);
      this.lastReply = claim ? { ...this.lastReply, task: this.task } : null;
      if (endedAt !== null) this.completeTask();
    }
    // A message from a round that has already ended (its record was read after the round's end was reported).
    if (at <= this.finishedAt) { if (item) { this.items.splice(this.items.indexOf(item), 1); this.schedule(); } this.changed(); return inputAt; }
    const itemSummary = summary || promptSummary(value, { keepFollowUp: true });
    if (item) Object.assign(item, { recordId: id, text: value, summary: itemSummary, state: 'working', started: at, expires: Infinity });
    else this.items.push({ id: `p${++this.count}`, recordId: id, text: value, summary: itemSummary, state: 'working', at, started: at, expires: Infinity });
    // Working prompts come first, in the order the agent took them up.
    this.items.sort((a, b) => (a.state === 'working' ? 0 : 1) - (b.state === 'working' ? 0 : 1) || (a.started ?? a.at) - (b.started ?? b.at));
    this.changed();
    return inputAt;
  }
  // Esc can return a queued send to the CLI's input. It is no longer submitted work.
  // Later provenance can retract a received machine message by its record identity too.
  cancel(text, at = this.now(), id = '') {
    const key = promptKey(text);
    const index = this.items.findIndex(item => id ? item.recordId === id : item.state === 'queued' && item.at <= at + 500 && promptKey(item.text) === key);
    const task = id && this.task?.id === id;
    if (index < 0 && !task) return;
    if (index >= 0) this.items.splice(index, 1);
    if (task) { this.task = null; this.lastReply = null; }
    this.schedule(); this.changed();
  }
  // A round ended at this time: the prompts it took up are done. A prompt taken up later belongs to the next
  // round. Only submissions the transcript has not recorded get a short while to be taken up.
  finish(at = this.now()) {
    const before = this.items.length;
    this.finishedAt = Math.max(this.finishedAt, at);
    this.items = this.items.filter(item => item.state !== 'working' || item.started > at);
    for (const item of this.items) if (item.state === 'queued' && !item.recordId) item.expires = Math.min(item.expires, this.now() + this.grace);
    const completed = this.task && this.task.at <= at && this.task.endedAt === null;
    if (completed) { this.task.endedAt = at; this.completeTask(); }
    this.schedule();
    if (this.items.length !== before || completed) this.changed();
  }
  // A final reply can reach the transcript reader after Stop; its timestamp still belongs to the finished round.
  reply(entry) {
    if (entry.at < (this.lastReply?.at || 0) || this.task && (entry.at < this.task.at || this.task.endedAt !== null && entry.at > this.task.endedAt)) return;
    this.lastReply = { at: entry.at, text: entry.original ?? entry.text ?? '', task: this.task };
    if (this.task && this.task.endedAt !== null) { this.completeTask(); this.changed(); }
  }
  completeTask() {
    const reply = this.lastReply?.task === this.task ? this.lastReply : null;
    const title = this.titleOf(reply?.text), summary = title && promptSummary(title);
    this.task.summary = summary || this.task.requestSummary;
    this.task.title = summary ? reply.text : this.task.text;
  }
  prune() {
    const now = this.now(), expired = this.items.filter(item => item.expires <= now);
    this.items = this.items.filter(item => item.expires > now);
    // A state read can reach expiry before the timer; it must release deferred completion too.
    if (expired.length) this.changed(expired);
  }
  schedule() {
    clearTimeout(this.timer); this.timer = null;
    const next = Math.min(...this.items.map(item => item.expires));
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => { this.timer = null; this.prune(); this.schedule(); }, Math.max(50, next - this.now() + 10));
    this.timer.unref?.();
  }
}

module.exports = { PromptQueue, PICTURE_ONLY, isTypedCommand, messageText, ownMessage, promptText, promptKey, promptCommand, promptSummary, rememberClaudeSource, claudeSessionSource };
