// A native session as the reading view reads a conversation: the model's items become ConversationEntry[] and the messages not yet in the
// conversation become pending prompts, and the reading view's own components draw both. Pure: the same model gives the same entries. A field no
// event carried stays empty (no time is 0, no output is made up); a thinking summary is not part of the reading view's conversation.
import { POSITIONS } from '../../shared/position-panes.ts';
import type { AgentActionBrief, ConversationEntry, Letter } from '../../shared/types';
import { currentLanguage, t } from '../../shared/i18n';
import { roleCallOf, roleLines, type RoleCall } from '../../shared/role-steps.ts';
import { memoryNoteOf } from '../../shared/memory-steps.ts';
import { copyTarget, unlisted, type RoomMember } from '../../shared/room-types.ts';
import { leadingMark, memberLabel, opensRound, splitQuote, type DeliveryNote, type MentionTarget, type MessageEntry, type PendingPrompt, type RoomSent } from '../reading/feed-parts';
import { goesOn } from '../reading/result-round.ts';
import { splitNotes } from '../../shared/message-notes.ts';
import type { FeedInsert } from '../reading/ConversationFeed';
import type { RoomLiveItem } from '../room/RoomLive';
import type { Draft } from './draft-handoff.ts';
import { isOver, itemsInOrder, type NativeItem, type NativeModel } from './native-model.ts';
import { noticeText } from './native-notices.ts';
import type { TakenModel } from './native-store.ts';
import { changedPaths, commandOf, fieldOf, generatedOf, itemState, messageText, oneMessagePerTurn, picturesOf, planText, shortPath, toolOf, type StepMark } from './native-words';

// The reading view's tool step, with what the step printed (a command's output, a tool's result): a "!" card shows it, and a failed round's last step
// gives the first line as its reason.
type Step = AgentActionBrief & { failed: boolean; output?: string; interrupted?: boolean; unconfirmed?: boolean };
// The room's note main adds after the owner's next message to the lead (electron/app/room-host.cjs claimNote): "你不在场时的对话" and one
// "<who> 对 <whom>：<words>" line per message, perhaps "另有 N 条，请查项目记录。". It is for the lead, so a record that kept it with the owner's words (a resumed
// Claude transcript) shows the owner's words alone. Codex keeps the note as a part of its own, which its replay joins to the words with one line break.
const ROOM_NOTE = /(?:^|\n\n?)你不在场时的对话(?:\n(?:[^\n]* 对 [^\n]*：[^\n]*|另有 \d+ 条，请查项目记录。))+$/;
// What main tells the lead of a new mode or team goes with the owner's next message too, before the room's note (electron/features/routing/mode-notes.cjs),
// one line each; the words of earlier releases are read as well, as in native-session/router.cjs.
const LEAD_NOTES = new RegExp("(?:(?:^|\\n\\n?)Agentrix: (?:the owner has just switched this conversation's mode, which replaces the mode you were told before\\. "
  + "Agentrix runs this session in (?:native|conductor) mode[:,] |(?:the owner changed (?:this team's roles|model routing)|this is your team as it stands now)\\. "
  + 'These seats replace (?:the ones|any) you were told before, including the table in the routing guide: )[^\\r\\n]+)+$');
export const ownerWords = (text: string) => text.replace(ROOM_NOTE, '').replace(LEAD_NOTES, '');
const userText = (item: NativeItem) => ownerWords(messageText(item));
// A message main sent the agent on its own (a wake-up or self-check after a role or a CI run ended): never the owner's words, so no bubble, no pending
// card and no line of the ↑↓ history. It stays an entry marked internal, as in a terminal conversation, because it may begin a round of its own (opensRound).
const internal = (item: NativeItem) => item.content.internal === true;
// The one of them the owner is told of, since the reply to it would come without a reason: the app was updated, or the update was not installed, and the work goes on
// (electron/app/carry-on.cjs noticeText). Its line stands under the hidden message, live and replayed alike, and is a notice, so no part of the round's result (isNotice).
const UPDATED = /^\[Agentrix\] Kapelo was updated from ([\w.+-]+) to ([\w.+-]+) and reopened\./;
const NOT_INSTALLED = /^\[Agentrix\] An update of Kapelo was not installed, so it reopened as ([\w.+-]+)\. /;
function updateLine(text: string): string | null {
  const [, from, to] = UPDATED.exec(text) ?? [], [, version] = NOT_INSTALLED.exec(text) ?? [];
  if (from) return t('Kapelo 已从 {from} 更新到 {to}，接着做', { from, to });
  return version ? t('更新没有装上，Kapelo 仍是 {version}，接着做', { version }) : null;
}
const updateLines = new WeakMap<MessageEntry, MessageEntry[]>();
function withUpdateLine(entry: MessageEntry): MessageEntry[] {
  const line = entry.internal ? updateLine(entry.text ?? '') : null;
  if (!line) return [entry];
  const known = updateLines.get(entry);
  if (known) return known;
  const lines = [entry, { id: `notice:${entry.id}`, at: entry.at, role: 'assistant' as const, text: line, notice: true as const }];
  updateLines.set(entry, lines);
  return lines;
}
const idOf = (item: NativeItem) => (typeof item.content.clientMessageId === 'string' && item.content.clientMessageId ? item.content.clientMessageId : item.id);

// What kind of step a tool is and what it is called, by its name as any of the CLIs spells it (TaskCreate, spawnAgent, view_file).
const plain = (name: string) => name.replace(/[^a-z0-9]/gi, '').toLowerCase();
const byName = (rows: [string, string][]) => new Map(rows.flatMap(([value, names]) => names.split(' ').map(name => [name, value] as const)));
const KINDS = byName([['command', 'bash powershell runcommand'], ['edit', 'edit write multiedit notebookedit'], ['read', 'read readfile viewfile viewfileoutline viewcodeitem'],
  ['search', 'grep glob ls listdir grepsearch findbyname'], ['web', 'webfetch websearch searchweb readurlcontent'], ['agent', 'task agent spawnagent'], ['skill', 'skill']]);
const TOOL_WORDS = byName([['查看图片', 'imageview'], ['开始审查', 'enteredreviewmode'], ['结束审查', 'exitedreviewmode'], ['压缩上下文', 'contextcompaction'], ['等待', 'sleep'],
  ['新建任务', 'taskcreate'], ['更新任务清单', 'taskupdate todowrite'], ['查看任务清单', 'tasklist taskget'], ['查找可用工具', 'toolsearch'], ['整理审查结果', 'reportfindings'],
  ['开始制定计划', 'enterplanmode'], ['提交计划', 'exitplanmode'], ['查看后台任务输出', 'taskoutput bashoutput'], ['停止后台任务', 'taskstop killshell killbash'],
  ['等待后台任务', 'monitor'], ['给助手发消息', 'sendmessage'], ['设置定时任务', 'croncreate'], ['取消定时任务', 'crondelete'], ['查看定时任务', 'cronlist'], ['安排稍后继续', 'schedulewakeup'],
  ['发送通知', 'pushnotification'], ['查看通知', 'readnotifications'], ['查看外部工具的资料', 'listmcpresources readmcpresource readmcpresourcedir'], ['更新外部工具', 'refreshmcptools'],
  ['切换工作副本', 'enterworktree exitworktree'], ['查找代码定义', 'lsp'], ['运行工作流', 'workflow']]);
// What Codex does with a helper it already has (collabAgentToolCall's tool, subAgentActivity's kind); any other of these items sends one out.
const HELPER_ITEMS = new Set(['collabAgentToolCall', 'subAgentActivity']);
const HELPER_WORDS = byName([['等待助手完成', 'wait'], ['给助手发消息', 'sendinput sendmessage followuptask resumeagent interacted'], ['停止助手', 'closeagent interruptagent interrupted'],
  ['查看助手进度', 'listagents'], ['助手已完成', 'completed']]);
// The field a kind of step is named by, and its words when the call gave none: a target is never empty, nor the tool's own name.
const TARGET_FIELDS: Partial<Record<AgentActionBrief['kind'], string[]>> = { read: ['file_path', 'path'], search: ['pattern', 'query'], web: ['url', 'query'],
  agent: ['description', 'prompt', 'message', 'subagent_type'], skill: ['skill'] };
const NAMELESS: Partial<Record<AgentActionBrief['kind'], () => string>> = { read: () => t('文件'), search: () => t('项目文件'), web: () => t('网页'), agent: () => t('子任务'), skill: () => t('技能') };
const spoken = (name: string) => name.replace(/[_-]+/g, ' ').trim() || name;
// A helper's task may be a whole brief: its first line, cut short.
const oneLine = (text: string, max = 80) => { const line = /^[^\r\n]*/.exec(text.trim())![0]; return line.length > max ? `${line.slice(0, max - 1)}…` : line; };
const namedTarget = (kind: AgentActionBrief['kind'], fields: Record<string, unknown>) =>
    oneLine(fieldOf(fields, ...TARGET_FIELDS[kind] ?? []), kind === 'agent' ? 80 : Infinity) || NAMELESS[kind]?.() || '';
// Why a call failed, where its provider says it apart from the output.
function failureOf({ content: { error } }: NativeItem, state: StepMark) {
  const said = error && typeof error === 'object' ? (error as { message?: unknown }).message : error;
  return state === 'failed' && typeof said === 'string' ? said : '';
}
// A role call without the tool's name, for a failed round's line ("… 失败：<reason>"); the feed's own line for it comes from `role`, with the team's names.
const roleTarget = (role: RoleCall, tool: string) => role.call === 'start_role' ? role.title ? t('安排任务：{title}', { title: role.title }) : t('安排任务')
  : roleLines({ kind: 'mcp', tool, target: '', detail: '', done: true, failed: true, role }, new Map(), new Map(), t)?.[0] ?? spoken(tool);

// A step that ended without a result is cut off, not done: it counts as failed, but is marked interrupted, so it is drawn as stopped and says so (step-end.ts).
// A step whose end the provider could not confirm ("unknown") is not drawn as done: it is marked unconfirmed (the reading view draws a question and counts it as no pass).
const marks = (state: StepMark) => ({ done: state !== 'running', failed: state === 'failed' || state === 'interrupted',
  ...(state === 'interrupted' ? { interrupted: true } : {}), ...(state === 'unknown' ? { unconfirmed: true } : {}) });

function toolStep(item: NativeItem, state: StepMark): Step {
  const { name, server: given, fields, path, result } = toolOf(item), joined = given ? null : /^mcp__(.+?)__(.+)$/.exec(name);
  const server = given ?? joined?.[1], kind = (server || /^mcp_/.test(name) ? 'mcp' : KINDS.get(plain(name)) ?? 'other') as AgentActionBrief['kind'];
  if (kind === 'command') return commandStep(item, state);
  if (kind === 'edit') return fileStep(item, state);
  // A conductor role call keeps the seat, title and run ids it named, so the feed can say which role does what.
  const role = roleCallOf(name, given, fields);
  // A project memory call keeps the note it named, so the feed draws it as one line with the note under it.
  const memory = memoryNoteOf(name, given, fields, result);
  const words = kind === 'other' ? toolWords(name, fields) : '';
  const target = role ? roleTarget(role, name) : server ? `${server} · ${spoken(joined?.[2] ?? name)}` : kind === 'mcp' ? spoken(name.slice(4))
    : kind === 'read' && path || namedTarget(kind, fields) || words || spoken(name);
  return { kind, tool: name, target, detail: '', ...(words && { phrase: words }), ...marks(state), output: result || failureOf(item, state), ...(role && { role }), ...(memory && { memory }) };
}
// The words of a tool that has some, '' for one known by its name only. A step told in them keeps them as its phrase, so the working line says them alone.
function toolWords(name: string, fields: Record<string, unknown>) {
  const words = TOOL_WORDS.get(plain(name)), subject = words === '新建任务' ? fieldOf(fields, 'subject') : '';
  return subject ? t('新建任务：{title}', { title: oneLine(subject) }) : words ? t(words) : '';
}

// A command line Codex says only reads, or only lists and searches, is told as Claude's Read and Grep; one it cannot tell, or a mixed one, stays a command, and so
// does the owner's own "!" line.
function lookOf(item: NativeItem): Pick<Step, 'kind' | 'target'> | null {
  const actions = Array.isArray(item.content.commandActions) ? item.content.commandActions as (Record<string, unknown> | null)[] : [];
  const kinds = new Set(actions.map(action => action?.type === 'read' ? 'read' : /^(list|search)/.test(String(action?.type)) ? 'search' : null)), [kind] = kinds;
  if (kinds.size !== 1 || !kind || item.id.startsWith('shell:')) return null;
  const targets = [...new Set(actions.map(action => fieldOf(action!, ...(kind === 'read' ? ['path', 'name'] : ['query', 'path']))).filter(Boolean))];
  const shown = kind === 'read' && targets.length > 1 ? targets.map(file => file.split(/[\\/]/).pop() || file) : targets;
  return { kind, target: shown.join('、') || NAMELESS[kind]!() };
}

function commandStep(item: NativeItem, state: StepMark): Step {
  // The command and its phrase (运行测试, 检查类型…) are main's, from the same rules the terminal transcript uses (electron/command-phrase.cjs), so the result
  // row's list of checks reads the same in both. A record that gives only the tool's input names the command there.
  const { command: given, phrase, cwd, exitCode, durationMs, output } = commandOf(item), mark = marks(state);
  // A "!" line's output the model did not get (main says so) is said on its card: the command ran, but the model never saw what it printed.
  const facts = [cwd && shortPath(cwd), !!exitCode && t('未正常结束（代码 {code}）', { code: exitCode }), durationMs !== null && t('用时 {seconds} 秒', { seconds: (durationMs / 1000).toFixed(1) }),
    item.content.modelDelivery === 'rejected' && t('输出未发送给模型')].filter(Boolean).join(' · ');
  const look = lookOf(item), step = { tool: 'command', detail: facts, ...mark, failed: mark.failed || !!exitCode, output: output || failureOf(item, state) };
  return look ? { ...step, ...look } : { ...step, kind: 'command', target: given || fieldOf(toolOf(item).fields, 'command'), ...(phrase ? { phrase } : {}) };
}

function fileStep(item: NativeItem, state: StepMark): Step {
  const { fields, result } = toolOf(item);
  // A change named by its path, else (an older record) by the input of the Edit or Write.
  const paths = changedPaths(item).filter(Boolean), named = paths.length ? paths : [fieldOf(fields, 'file_path', 'path', 'notebook_path')].filter(Boolean);
  return { kind: 'edit', tool: 'file-change', target: named.join('、'), detail: '', ...marks(state), written: named, output: result || failureOf(item, state) };
}

// A step the provider gives no kind of its own (Codex's item types), in words; its type is never shown. A helper's step reads as Claude's Agent call does.
function providerStep(item: NativeItem, state: StepMark): Step {
  const type = String(item.content.providerType ?? 'other'), named = fieldOf(item.content, 'name', 'tool'), { fields } = toolOf(item), reason = failureOf(item, state);
  const step = { tool: type, detail: '', ...marks(state), ...(reason ? { output: reason } : {}) };
  if (!HELPER_ITEMS.has(type)) {
    const words = toolWords(type, fields) || toolWords(named, fields);
    return { ...step, kind: 'other', target: words || (named ? spoken(named) : t('内置工具')), ...(words && { phrase: words }) };
  }
  const helper = HELPER_WORDS.get(plain(named || fieldOf(fields, 'kind')));
  return { ...step, ...(helper ? { kind: 'other', target: t(helper), phrase: t(helper) } : { kind: 'agent', target: namedTarget('agent', fields) }) };
}
function webStep(item: NativeItem, state: StepMark): Step {
  const reason = failureOf(item, state);
  return { kind: 'web', tool: 'web', target: fieldOf(item.content, 'query') || messageText(item) || namedTarget('web', toolOf(item).fields),
    detail: '', ...marks(state), ...(reason ? { output: reason } : {}) };
}
function stepOf(item: NativeItem, settled: boolean): Step | null {
  const state = itemState(item, settled);
  const step = ((): Step | null => {
    switch (item.kind) {
      case 'command': return commandStep(item, state);
      case 'file-change': return fileStep(item, state);
      // The question tool is asked as a card and answered there; a step for it would say the same thing twice.
      case 'tool': return toolOf(item).name === 'AskUserQuestion' ? null : toolStep(item, state);
      case 'web': return webStep(item, state);
      case 'other': return providerStep(item, state);
      default: return null;
    }
  })();
  const said = state === 'interrupted' ? t('已中断') : state === 'unknown' ? t('结果未能确认') : '';
  return step && said ? { ...step, detail: [step.detail, said].filter(Boolean).join(' · ') } : step;
}

// The messages not in the conversation yet: one the runtime refused (an item marked unsent, or a rejected receipt) or holds in its queue.
// A refused one is lost, a queued one waits; both are drawn as pending messages and neither is a message of the conversation.
const refused = (model: NativeModel, item: NativeItem) => item.content.unsent === true || model.receipts[idOf(item)] === 'rejected';
const held = (model: NativeModel, item: NativeItem) => refused(model, item) || model.receipts[idOf(item)] === 'queued';

// The earlier of a message's two times, one not known (0) left out: a message sent from here was sent when it left the box, however late the runtime
// took it (one it held in its queue), so it stays above what was said after it.
const earliest = (at: number, sentAt: number | undefined) => sentAt && sentAt > 0 && (!at || sentAt < at) ? sentAt : at;

// The turn that took a message of the owner's, by the events' own words; none while nobody named it.
const takerOf = (model: TakenModel, item: NativeItem) => { const id = idOf(item); return item.id === id && model.receipts[id] ? model.taken?.[id] : item.turnId; };
// The owner's messages that joined a turn already under way, by the turns the events name and never by time: the turn that ran as the message was sent is
// the one that took it, and an earlier message is that turn's too. A message put in as it was sent (Claude's, under its own id) is taken where its receipt
// says; one the runtime echoed (Codex's, live or replayed) is in the turn its item names. Over ACP every message is a turn of its own, and a replayed history bears one id throughout.
function joinedOf(model: TakenModel, list: readonly NativeItem[]): ReadonlySet<NativeItem> {
  const joined = new Set<NativeItem>(), begun = new Set<string>();
  if (oneMessagePerTurn(model.identity?.transport)) return joined;
  for (const item of list) {
    if (item.kind !== 'user-message' || item.content.discarded === true || held(model, item)) continue;
    const turn = takerOf(model, item);
    if (!turn) continue;
    if (turn === item.turnId && begun.has(turn) && !internal(item)) joined.add(item);
    begun.add(turn);
  }
  return joined;
}

// The entries as they are read: a message the running turn left for a later one has its item where it was sent, perhaps above all of that turn's answer, and
// stands right before the first item of the turn that took it. Until that turn shows one it follows the turn it was sent in and the one that took the message before it.
function inTurns(model: TakenModel, list: readonly NativeItem[], entries: readonly (MessageEntry | null)[]): readonly (MessageEntry | null)[] {
  if (oneMessagePerTurn(model.identity?.transport)) return entries;
  const left = new Set(list.filter((item, place) => { const turn = item.kind === 'user-message' && entries[place] && takerOf(model, item); return !!turn && turn !== item.turnId; }));
  if (!left.size) return entries;
  const first = new Map<string | null, number>(), last = new Map<string | null, number>(), moved = new Map<number, MessageEntry[]>();
  list.forEach(({ turnId }, place) => { if (!first.has(turnId)) first.set(turnId, place); last.set(turnId, place); });
  const after = (turn: string | null | undefined) => turn ? (last.get(turn) ?? -1) + 1 : 0;
  let before: string | null | undefined;
  const stay = entries.map((entry, place) => {
    const item = list[place];
    if (!entry || item.kind !== 'user-message') return entry;
    const turn = takerOf(model, item), to = left.has(item) ? first.get(turn!) ?? Math.max(after(item.turnId), after(before)) : place;
    before = turn;
    if (to <= place + 1) return entry;
    moved.set(to, [...moved.get(to) ?? [], entry]);
    return null;
  });
  return moved.size ? [...stay.flatMap((entry, place) => [...moved.get(place) ?? [], entry]), ...moved.get(stay.length) ?? []] : entries;
}

// One item's entry, or null when it shows none. held: the runtime has not taken the message (only a user message reads it); own: the message as
// sent from here (only a user message reads it); settled: its turn is over (only a step reads it); joined: joinedOf names it.
// A letter of the two positions is a notice by its id too, so no part of a round's result (isNotice). One that lacks its sides or its words is not drawn.
function letterEntry(item: NativeItem, at: number): MessageEntry | null {
  const letter = item.content.letter as Partial<Letter> | undefined, side = (name: unknown) => (POSITIONS as readonly unknown[]).includes(name);
  if (!letter || !side(letter.from) || !side(letter.to)) return null;
  const text = typeof letter.text === 'string' ? letter.text : '', title = typeof letter.title === 'string' ? letter.title : '';
  if (!text.trim() && !title.trim()) return null;
  const no = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;
  return { id: `notice:${item.id}`, at: no(letter.at) ?? at, role: 'assistant', text: text || title, notice: true, letter: { no: no(letter.no), from: letter.from!, to: letter.to!,
    kind: letter.kind ?? 'word',
    title, text, task: no(letter.task), status: letter.status ?? null, at: no(letter.at) } };
}

// How many pictures the record left out of an item, where it says so.
const lostIn = ({ content: { missingImages } }: NativeItem) => typeof missingImages === 'number' && missingImages > 0 ? { missingImages } : {};
function entryOf(item: NativeItem, { held, own, settled, joined }: Omit<Made, 'language' | 'entry'>): MessageEntry | null {
  const at = item.at ?? 0, line = noticeText(item), spoke = item.model ? { model: item.model } : {};
  if (internal(item)) return item.kind === 'user-message' && !held ? { id: item.id, at, role: 'user', text: userText(item), internal: true } : null;
  if (item.kind === 'user-message') {
    // Where the record left pictures out, the ones this window still holds are all of them, unless it lost some itself.
    const text = userText(item), mine = own?.images?.length && !own.missing ? own.images : undefined, partial = item.content.imagesOmitted === true;
    const pictures = partial ? mine ?? picturesOf(item) : picturesOf(item) ?? mine, omitted = partial && !mine, shown = { at: earliest(at, own?.at), role: 'user' as const, text };
    return !held && (text || pictures || omitted) ? { id: item.id, ...shown, ...(pictures ? { images: pictures } : {}), ...(omitted ? { imagesOmitted: true, ...lostIn(item) } : {}),
      ...(joined ? { joined: true as const } : {}) } : null;
  }
  if (item.kind === 'agent-message' || item.kind === 'plan') {
    const text = item.kind === 'plan' ? planText(item) : messageText(item), generated = generatedOf(item), pictures = picturesOf(item);
    // A drawn picture is drawn by the feed only with a picture to show; its words may be none. Its project copy's line
    // shows with or without the picture.
    // Main marks a message or plan that calls the owner (@主人) on its content; the reading view marks that paragraph.
    const asks = item.content.mentionsOwner === true ? { mentionsOwner: true as const } : {};
    return text || generated && pictures ? { id: item.id, at, role: 'assistant', text, ...spoke, ...asks, ...(generated ? { generated, ...(pictures ? { images: pictures } : {}) } : {}) } : null;
  }
  if (item.kind === 'letter') return letterEntry(item, at);
  if (line) return { id: item.id, at, role: 'assistant', text: line, notice: true };
  // The pictures a step gave back belong to its output; `imagesOmitted` where some or all could not be kept.
  const tool = stepOf(item, settled), images = picturesOf(item), omitted = item.content.imagesOmitted === true;
  return tool ? { id: item.id, at, role: 'tool', tool, ...(images ? { images } : {}), ...(omitted ? { imagesOmitted: true } : {}), ...spoke } : null;
}

// The entry made for an item, with what it was made from: the model keeps an unchanged item's object from batch to batch, so the same item read
// the same way gives back the same entry and the feed's finished turns see nothing new.
// Its words are written in the language of the moment it was made.
type Made = { held: boolean; own: SentMessage | undefined; settled: boolean; joined: boolean; language: string; entry: MessageEntry | null };
const made = new WeakMap<NativeItem, Made>();
function cachedEntry(model: NativeModel, item: NativeItem, own: SentMessage | undefined, settled: boolean, joined: boolean) {
  // Only what the item's kind reads is part of the key, so a turn's end remakes its steps and not its messages.
  const user = item.kind === 'user-message', step = !user && item.kind !== 'agent-message' && item.kind !== 'plan' && !noticeText(item);
  const key = { held: user && held(model, item), own: user ? own : undefined, settled: step && settled, joined, language: currentLanguage() }, known = made.get(item);
  if (known && known.held === key.held && known.own === key.own && known.settled === key.settled && known.joined === joined && known.language === key.language) return known.entry;
  const entry = entryOf(item, key);
  made.set(item, { ...key, entry });
  return entry;
}

// The entries last made for an order (null for an item that shows none), and what they were made from: while only items changed since, as with each
// streamed piece, only those items are asked for their entries again, which a long conversation would otherwise pay for all of its items.
type Read = { list: readonly NativeItem[]; from: readonly unknown[]; joined: ReadonlySet<NativeItem>; entries: readonly (MessageEntry | null)[] };
const reads = new WeakMap<string[], Read>();
const NONE_SENT: readonly SentMessage[] = [];

// sent: the messages sent from here, by id: the pictures that went with one (a record that carries none has them here) and when it was sent.
export function nativeEntries(model: TakenModel, sent: readonly SentMessage[] = NONE_SENT): ConversationEntry[] {
  // A step with no result once its turn is over (the session ended, or is idle with no turn running) is cut off, not running.
  const settled = isOver(model) || model.session?.state === 'idle' && !model.turn.running;
  const list = itemsInOrder(model), from = [sent, model.receipts, settled, currentLanguage()], last = reads.get(model.order);
  const known = last?.from.every((value, index) => value === from[index]) ? last : undefined;
  const joined = joinedOf(model, list), mine = new Map(sent.map(message => [message.id, message]));
  const entries = list.map((item, place) => known?.list[place] === item && known.joined.has(item) === joined.has(item) ? known.entries[place]
    : item.content.discarded === true ? null : cachedEntry(model, item, mine.get(idOf(item)), settled, joined.has(item)));
  reads.set(model.order, { list, from, joined, entries });
  return inTurns(model, list, entries).flatMap(entry => entry ? withUpdateLine(entry) : []);
}

// missing: how many of its pictures this window lost over a reload.
export type SentMessage = { id: string; text: string; images?: string[]; at: number; missing?: number };
// missing: how many pictures main's record left out of a refused message that this window has not either.
export type NativePending = { prompts: PendingPrompt[]; queued: ReadonlySet<string>; lost: ReadonlySet<string>; missing: ReadonlyMap<string, number> };

// One whose pictures are gone can have nothing left to send again.
export const hasContent = ({ text, images }: Pick<PendingPrompt, 'text' | 'images'>) => !!text.trim() || !!images?.length;

// What the owner sent that the conversation does not show: sent here and not echoed yet (sending), held in the runtime's queue (queued), or
// refused (lost, never delivered, so the owner may send it again). A receipt of unknown delivery stays "sending": it is neither lost nor resent.
export function nativePending(model: NativeModel, sent: readonly SentMessage[], discarded: ReadonlySet<string> = new Set()): NativePending {
  const users = itemsInOrder(model).filter(item => item.kind === 'user-message' && !internal(item));
  const prompts = new Map<string, PendingPrompt>(), queued = new Set<string>(), lost = new Set<string>(), missing = new Map<string, number>();
  const add = (id: string, prompt: Omit<PendingPrompt, 'id' | 'role'>) => { if (!discarded.has(id)) prompts.set(id, { id, role: 'user', ...prompt }); };
  for (const item of users) {
    const id = idOf(item);
    if (item.content.discarded !== true && held(model, item)) {
      (refused(model, item) ? lost : queued).add(id);
      // An older record says only that some are gone.
      const { imagesOmitted } = item.content;
      if (lost.has(id) && imagesOmitted === true) missing.set(id, lostIn(item).missingImages ?? 1);
      add(id, { text: userText(item), at: item.at ?? 0, sending: false, images: picturesOf(item) });
    }
  }
  const known = new Set(users.map(idOf));
  for (const message of sent) {
    const status = model.receipts[message.id], present = prompts.get(message.id);
    if (present) {
      if (message.images?.length && !message.missing && !present.images) missing.delete(message.id);
      prompts.set(message.id, { ...present, at: earliest(present.at, message.at), images: present.images ?? message.images });
      continue;
    }
    if (known.has(message.id)) continue;
    if (status === 'rejected') lost.add(message.id); else if (status === 'queued') queued.add(message.id);
    if (message.missing) missing.set(message.id, message.missing);
    add(message.id, { text: message.text, at: message.at, sending: !status || status === 'unknown', images: message.images });
  }
  for (const id of discarded) { lost.delete(id); queued.delete(id); missing.delete(id); }
  return { prompts: [...prompts.values()].sort((a, b) => a.at - b.at), queued, lost, missing };
}

// The message the runtime sends next once the turn in hand ends: the oldest it holds.
export const nextQueued = ({ prompts, queued }: NativePending) => prompts.find(prompt => queued.has(prompt.id))?.id ?? null;

// The place of the message that began the latest round, -1 before any.
function roundStart(entries: readonly ConversationEntry[]) {
  let start = entries.length - 1;
  while (start >= 0 && !opensRound(entries, start)) start--;
  return start;
}

// Whether the latest round (after the last message that began one) holds a "!" line: it has no message of its own, so the message above it is not the round's
// to send again.
export const shellRound = (entries: readonly ConversationEntry[]) => entries.slice(roundStart(entries) + 1).some(entry => entry.id.startsWith('shell:'));

// Whether the latest turn began with main's own 继续, which goes on with a message of the owner's that an earlier turn took: that one stands in the
// conversation whatever became of the 继续.
export const wentOn = (model: NativeModel) => itemsInOrder(model).some(item => internal(item) && idOf(item) === model.opener && goesOn(userText(item)));

// The step the agent is on now, for the line that says what it is doing; null when no step runs.
export const runningStep = (entries: readonly ConversationEntry[]) => entries.filter(entry => entry.tool && !entry.tool.done).at(-1)?.tool ?? null;

// What the owner has sent in this conversation, oldest first, for ↑ in the message box: the messages of the conversation (the history replayed after a
// run-mode switch included), the "!" lines among them, and those not echoed yet, each without the quote, the video and the files it carried,
// as the reading view keeps what was typed (a "> " line that names nobody is words they wrote). The last 50.
export const SENT_KEPT = 50;
// What the owner typed for an entry: a message, or the command of a "!" line (its card is the item shell:<id> main publishes), written with its "!" as it was typed.
const said = (entry: ConversationEntry) => entry.role === 'user' ? entry.internal ? '' : entry.text ?? ''
  : entry.role === 'tool' && entry.id.startsWith('shell:') && entry.tool?.target ? `!${entry.tool.target}` : '';
export const sentTexts = (entries: readonly ConversationEntry[], pending: readonly PendingPrompt[]): string[] => sentMessages(entries, pending).map(({ text }) => text);

// The same with whom each went to (to: none for one to the lead that carries no mark), the marks apart from its words. seat, copy: the member's, and the run of
// a copy the owner chose, where the window knows them; else the member goes by the name shown.
export type SentTo = { name: string; lead?: true; seat?: string | null; copy?: { runId: string } };
// whole: the message as it went out, which its quote, pictures, video and files are taken from (asDraft); missing: how many of its pictures nobody holds in full any more.
type Whole = { text: string; images?: readonly string[]; missing?: number };
export type Sent = { at: number; text: string; to: readonly SentTo[]; whole: Whole };
// lead, members: the names the marks are read by, as the bubbles read them; room: the messages that went to members alone (roomMessages), each in its place by time;
// receipts: those of the members a message not in the conversation yet went to as well; missing: as nativePending has it.
type Marks = { lead?: string | null; members?: Parameters<typeof leadingMark>[2]; room?: readonly Sent[]; receipts?: ReadonlyMap<string, NonNullable<MessageEntry['deliveries']>>;
  missing?: ReadonlyMap<string, number> };
const wordsAlone = (message: string) => { const { text } = splitNotes(message), { who, rest } = splitQuote(text); return (who ? rest : text).trim(); };
// An older record says only that some of an entry's pictures are gone. Those of a step are its output.
function wholeEntry(entry: MessageEntry & { missingImages?: number }): Whole {
  const { role, internal: hidden, images, imagesOmitted, missingImages = 1 } = entry, text = said(entry);
  return role === 'user' && !hidden ? wholeOf(text, images, imagesOmitted ? missingImages : undefined) : { text };
}
const wholeOf = (text: string, images?: readonly string[], missing?: number): Whole => ({ text, ...(images?.length && { images }), ...(missing && { missing }) });
// One without words is still a message by its pictures or its files.
const bringsBack = ({ text, whole }: Sent) => !!text || !!whole.images?.length || splitNotes(whole.text).files.length > 0;
function marksApart(at: number, whole: Whole, { lead, members = [] }: Marks, copies?: readonly string[], notes: readonly DeliveryNote[] = []): Sent {
  const words = wordsAlone(whole.text);
  if (!lead || !words.startsWith('@')) return { at, text: words, to: [], whole };
  const known = notes.flatMap(({ seat, name, copy }) => seat ? [{ name: memberLabel({ seat, name }, t), sent: name, seat, copy }] : []);
  const { names, rest } = leadingMark(words, lead, [...members, ...known.map(({ name, sent }) => ({ sent, shown: name }))], copies);
  return { at, text: rest, whole, to: names.map((name, index) => index ? known.find(member => member.name === name) ?? { name } : { name, lead: true }) };
}
export function sentMessages(entries: readonly MessageEntry[], pending: readonly PendingPrompt[], marks: Marks = {}): Sent[] {
  const sent = [...entries.map(entry => marksApart(entry.at, wholeEntry(entry), marks, entry.to, entry.deliveries)),
    ...pending.map(({ id, at, text, images }) => {
      const notes = marks.receipts?.get(id), shown = notes?.withLead?.shown?.(text);
      return marksApart(at, wholeOf(shown?.text ?? text, images, marks.missing?.get(id)), marks, shown?.to, notes);
    })];
  for (const message of marks.room ?? []) { const next = sent.findIndex(({ at }) => at > message.at); sent.splice(next < 0 ? sent.length : next, 0, message); }
  return sent.filter(bringsBack).slice(-SENT_KEPT);
}
// The owner's messages to members alone among the room's items as the view was handed them: this window's own bubbles (RoomSentEntries) and those main recorded
// (RoomLive.tsx); one drawn elsewhere, of which the room only says who refused it, has another key than its item.
type RoomNode = { props?: { messages?: readonly RoomSent[]; item?: Parameters<typeof RoomLiveItem>[0]['item'] } };
export const roomMessages = (inserts: readonly FeedInsert[]): Sent[] => inserts.flatMap(({ key, node }): Sent[] => {
  const { messages = [], item } = (node as RoomNode | null)?.props ?? {};
  if (item?.kind === 'say' && item.key === key && item.speaker.kind === 'owner') {
    const to = item.deliveries.length ? item.deliveries : item.to.map(seat => ({ seat, copy: undefined }));
    // The room keeps previews of a message's pictures at most, and none of those is what was sent.
    return [{ at: item.at ?? 0, text: wordsAlone(item.text), whole: wholeOf(item.text, undefined, item.imageCount), to: to.map(({ seat, copy }) => ({ name: '', seat, copy })) }];
  }
  return messages.map(({ at, text, images, to, seats, copies }) => ({ at, text: wordsAlone(text), whole: wholeOf(text, images),
    to: to.map((name, index) => ({ name, seat: seats[index], copy: copies?.[index] })) }));
}).sort((a, b) => a.at - b.at);

// Whom such a message goes to when it is sent again, by the team as it is now: a member the team has no more is named (gone) and gets no mark, and with nobody
// left the message is for nobody until the owner chooses, never for the lead instead. A team not read yet, or an empty one (team mode off), takes off nobody whose seat is known.
export type Recipients = Pick<Draft, 'targets' | 'gone' | 'nobody'>;
export function recipientsNow(to: readonly SentTo[], team: readonly RoomMember[] | null): Recipients {
  const found = to.map(({ name, lead, seat, copy }): MentionTarget | undefined => {
    if (!team?.length) return lead ? { ...unlisted('lead'), name, lead } : seat ? { ...(copy ? copyTarget([], { ...copy, of: seat }) : unlisted(seat)), seat, name: name || seat } : undefined;
    const chosen = copy && copyTarget(team, { ...copy, of: seat ?? '' });
    if (chosen) return team.some(member => member.seat === chosen.copy.of) ? chosen : undefined;
    const at = lead ? 0 : team.findIndex(member => seat ? member.seat === seat : member.name === name || memberLabel(member, t) === name);
    return at ? team[at] : { ...team[0], lead: true };
  });
  const targets = found.flatMap(target => target ?? []), gone = team?.length ? to.flatMap(({ name }, index) => found[index] || !name ? [] : [name]) : [];
  return { targets, gone: gone.length ? gone : undefined, nobody: targets.length ? undefined : true };
}
