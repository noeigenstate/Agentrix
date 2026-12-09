// The room's earlier conversations as the reading view draws them: main's history pages (src/shared/room-types.ts) become ConversationEntry lists,
// one feed per run of the same speaker, with the input no one proved was the owner's drawn apart (never as 你) and a switch line between segments.
// Only words and pictures are kept: tool steps never enter the conversation (the owner's pure conversation). Pure, so the view and its tests share it.
import type { ConversationEntry } from '../../shared/types';
import type { AgentProvider } from '../../shared/agent-events';
import type { RoomAgentSpeaker, RoomBlock, RoomDelivery, RoomDeliveryStatus, RoomEntry, RoomHistoryPage, RoomTarget } from '../../shared/room-types';
import { adapterOf } from '../../../electron/features/cli-adapters/registry.mjs';
import { modelName } from '../../shared/model-name.ts';

export type RoomGroup = RoomHistoryPage['segments'][number];
type Seam = Extract<RoomBlock, { kind: 'seam' }>;
// to: the members an owner's message to the room went to, by name; deliveries: main's receipt for each, by name (the reading view's MessageEntry).
export type HistoryEntry = ConversationEntry & { imagesOmitted?: boolean; to?: readonly string[];
  deliveries?: ReadonlyArray<{ name: string; status: RoomDeliveryStatus; reason?: string; blockedBy?: string; accessNote?: RoomDelivery['accessNote'] }> };
// The names of the members a message went to, as the view knows the team.
export type TargetNames = (targets: readonly RoomTarget[]) => string[];
// Main's receipt for each member, by name, with main's reason when it never arrived or waits for the member, the role it queued behind (by main's
// name) and why the run was read-only. A recorded message keeps no 撤回, so when the wait ends is left out.
const deliveryNotes = (deliveries: readonly RoomDelivery[], names: TargetNames) => deliveries.map(({ target, status, reason, blockedBy, accessNote }) =>
  ({ name: names([target])[0], status, ...(reason ? { reason } : {}), ...(blockedBy ? { blockedBy: blockedBy.name || names([{ seat: blockedBy.seat }])[0] } : {}),
    ...(accessNote ? { accessNote } : {}) }));
// role: the team role a feed speaks as (null for the lead, named by the live conversation's rule); model: only a model main verified.
export type RoomPart =
  | { kind: 'feed'; key: string; agent: AgentProvider; role: 'lead' | 'role' | 'subagent'; seatId: string | null; seatName: string | null; model: string | null; entries: HistoryEntry[] }
  | { kind: 'unconfirmed'; key: string; entry: HistoryEntry }
  | { kind: 'seam'; key: string; at: number | null; seam: Seam };
type Feed = Extract<RoomPart, { kind: 'feed' }>;

const verifiedModel = (speaker: RoomAgentSpeaker) => speaker.modelVerified && speaker.model ? speaker.model : null;
const speakerKey = (speaker: RoomAgentSpeaker, fallback: AgentProvider) => `${speaker.role}|${speaker.seatId ?? ''}|${speaker.agent ?? fallback}`;

// One record as a conversation entry, or null when it holds nothing to read (a record of tool steps only) or the lead's conversation holds it (an owner's
// message the lead got as well, withLead); an owner's message to members names them.
export function historyEntry(entry: RoomEntry, names?: TargetNames): HistoryEntry | null {
  if (entry.withLead) return null;
  const text = entry.blocks.flatMap(block => block.kind === 'text' && block.text.trim() ? [block.text] : []).join('\n\n');
  const pictures = entry.blocks.flatMap(block => block.kind === 'images' ? block.items : []);
  const omitted = entry.blocks.some(block => block.kind === 'images' && block.omitted);
  if (!text && !pictures.length && !omitted) return null;
  const agent = entry.speaker.kind === 'agent' ? entry.speaker : null, model = agent && verifiedModel(agent), generated = pictures.find(picture => picture.generated)?.generated;
  return { id: entry.id, at: entry.at ?? 0, role: agent ? 'assistant' : 'user', text, ...(pictures.length ? { images: pictures.map(picture => picture.src) } : {}),
    ...(agent && generated ? { generated: { path: generated.path, prompt: generated.prompt } } : {}), ...(model ? { model } : {}),
    ...(agent && entry.mentionsOwner === true ? { mentionsOwner: true as const } : {}),
    ...(entry.speaker.kind === 'owner' ? { sender: { kind: 'owner' as const } } : {}), ...(omitted ? { imagesOmitted: true } : {}),
    ...(entry.speaker.kind === 'owner' && entry.targets?.length && names ? { to: names(entry.targets) } : {}),
    ...(entry.speaker.kind === 'owner' && entry.deliveries?.length && names ? { deliveries: deliveryNotes(entry.deliveries, names) } : {}) };
}

// A segment's records as parts: a feed runs while the same agent speaks, the owner's words join the feed they answer or open, and an input of
// unconfirmed origin stands alone. The segment ends with the switch line to the next one, when main gave it.
export function segmentParts({ segment, entries, switchAfter }: RoomGroup, names?: TargetNames): RoomPart[] {
  const parts: RoomPart[] = [];
  // The lead's model, when its records name none, is the segment's verified one; a role's is only its own.
  const voice = (speaker: RoomAgentSpeaker) => ({ agent: speaker.agent ?? segment.agent, role: speaker.role, seatId: speaker.seatId, seatName: speaker.seatName,
    model: verifiedModel(speaker) ?? (speaker.role === 'lead' ? verifiedModel(segment.speaker) : null) });
  const open = (speaker: RoomAgentSpeaker, id: string): Feed => {
    const made: Feed = { kind: 'feed', key: `${segment.id}:${id}`, ...voice(speaker), entries: [] };
    parts.push(made);
    return made;
  };
  let feed: Feed | null = null;
  for (const record of entries) {
    const entry = historyEntry(record, names), speaker = record.speaker;
    if (!entry) continue;
    // Agentrix's notice to the agent is never drawn, but it stays in the feed as main's own message, where the answer to it may begin a round (opensRound).
    if (speaker.kind === 'system') { feed?.entries.push({ ...entry, sender: { kind: 'system' }, internal: true }); continue; }
    if (speaker.kind === 'unconfirmed_input') { parts.push({ kind: 'unconfirmed', key: entry.id, entry }); feed = null; continue; }
    if (speaker.kind === 'owner') { feed ??= open(segment.speaker, entry.id); feed.entries.push(entry); continue; }
    // The owner's words alone do not fix who answers them: the first agent to speak takes the feed; another agent opens its own.
    const spoke = feed?.entries.some(item => item.role === 'assistant');
    if (feed && !spoke) Object.assign(feed, voice(speaker));
    if (!feed || spoke && speakerKey(speaker, segment.agent) !== `${feed.role}|${feed.seatId ?? ''}|${feed.agent}`) feed = open(speaker, entry.id);
    feed.entries.push(entry);
  }
  const seam = switchAfter?.blocks.find((block): block is Seam => block.kind === 'seam');
  if (switchAfter && seam) parts.push({ kind: 'seam', key: switchAfter.id, at: switchAfter.at, seam });
  return parts;
}

// The room's groups as parts. A conversation that ended with nothing in it (a pane restarted before its first message) draws no new-conversation
// line of its own: the line before it, or none, already stands where it began, so restarts never stack such lines.
export function roomParts(groups: readonly RoomGroup[], names?: TargetNames): RoomPart[] {
  let drawn = false;
  return groups.flatMap(group => segmentParts(group, names)).filter(part => {
    const empty = part.kind === 'seam' && part.seam.reason === 'new-conversation' && !drawn;
    drawn = part.kind !== 'seam';
    return !empty;
  });
}

// An older page goes before the groups already shown; a segment cut between two pages is one group again, keeping the newer page's switch line.
export function prependPage(older: readonly RoomGroup[], shown: readonly RoomGroup[]): RoomGroup[] {
  const last = older.at(-1), first = shown[0];
  if (!last || !first || last.segment.id !== first.segment.id) return [...older, ...shown];
  return [...older.slice(0, -1), { ...first, entries: [...last.entries, ...first.entries] }, ...shown.slice(1)];
}

type Translate = (text: string, values?: Record<string, string | number>) => string;
const clock = (at: number | null) => at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
// A speaker of a switch: its model when main verified it, otherwise only the CLI it ran in, never a model guessed.
const who = (speaker: RoomAgentSpeaker, t: Translate) => verifiedModel(speaker) ? modelName(speaker.model!)
  : speaker.agent ? adapterOf(speaker.agent)?.manifest.label ?? speaker.agent : t('未知');

// The switch line: "总指挥由 Fable 5.2 换为 gemini-4-neon · 23:57", or a new conversation begun in the same seat.
export function seamWords({ seam, at }: Extract<RoomPart, { kind: 'seam' }>, lead: string, t: Translate) {
  const words = seam.reason === 'new-conversation' ? t('开始了新的对话')
    : t('{lead}由 {from} 换为 {to}', { lead, from: who(seam.from, t), to: who(seam.to, t) });
  return [words, clock(at)].filter(Boolean).join(' · ');
}
