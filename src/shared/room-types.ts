import type { AgentProvider } from './agent-events';
import type { Result } from './types';
import type { MemberPresence, MemberStuck } from './member-state.ts';

export type RoomAgent = AgentProvider;

export type RoomAgentSpeaker = {
  kind: 'agent';
  role: 'lead' | 'role' | 'subagent';
  seatId: string | null;
  seatName: string | null;
  agent: RoomAgent | null;
  model: string | null;
  modelVerified: boolean;
  runId: string | null;
};

export type RoomSpeaker =
  | RoomAgentSpeaker
  | { kind: 'owner' }
  | { kind: 'unconfirmed_input' }
  | { kind: 'system'; source: 'switch' | 'notice' };

export type RoomProvenance = 'owner_ipc' | 'owner_hook' | 'runtime_event' | 'transcript' | 'memory' | 'unconfirmed';

export type RoomImage = {
  status: 'ready';
  src: string;
  generated?: { path: string; prompt: string };
};

export type RoomToolStep = {
  kind: string;
  label: string;
  status: string;
  detail: string;
  output: string;
};

// One check a role ran, as it handed it back: its command, result and note.
export type HandbackCheck = { command: string; status: 'pass' | 'fail' | 'skipped' | 'error' | 'running'; note?: string };
export type RoomBlock =
  | { kind: 'text'; text: string }
  | { kind: 'images'; items: RoomImage[]; omitted?: boolean; count?: number }
  | { kind: 'tool-group'; entries: RoomToolStep[] }
  | { kind: 'dispatch'; runId: string; seat: string | null; title: string; state: 'running' | 'waiting' | 'done' | 'failed' | 'stopped';
      readOnly: boolean; startedAt: number; endedAt: number | null; speaker?: RoomAgentSpeaker | null; toOwner?: boolean }
  | { kind: 'role-question'; runId: string; text: string; awaiting: 'owner' | 'lead' }
  // findings, ran and unverified: the role's own handed-back fields apart from its words (older records have none).
  | { kind: 'handback'; runId: string; summary: string; changedFiles: number; checks: { passed: number; failed: number }; needsDecision: number;
      findings?: string[]; ran?: HandbackCheck[]; unverified?: string[] }
  // A run stopped midway hands nothing back: its end is the task's change. changedFiles: what it left in the working tree. by: who stopped it, only when
  // main proved it; next: the run that carries the same task on, only when main proved it.
  | { kind: 'run-stop'; runId: string; seat: string | null; title: string; startedAt: number; endedAt: number | null; changedFiles: number;
      by?: 'lead' | 'owner' | 'connection' | null; next?: { runId: string; title: string } | null }
  // answeredAt: when the answer came (the record keeps the question's time); older records have none.
  | { kind: 'role-talk'; askId: string; from: RoomAgentSpeaker; to: RoomAgentSpeaker; question: string; answer: string | null; answeredAt?: number | null; woke?: true }
  | { kind: 'seam'; reason: 'lead-switch' | 'new-conversation'; from: RoomAgentSpeaker; to: RoomAgentSpeaker };

export type RoomEntry = {
  id: string;
  roomId: string;
  segmentId: string;
  turnId: string | null;
  at: number | null;
  speaker: RoomSpeaker;
  provenance: RoomProvenance;
  blocks: RoomBlock[];
  targets?: RoomTarget[];
  deliveries?: RoomDelivery[];
  delivery?: 'failed';
  replyTo?: { entryId: string; excerpt: string };
  // An agent's entry with a paragraph that opens with the owner's @ (@主人 / @Owner): the window marks that paragraph.
  mentionsOwner?: true;
  // An owner's message the lead got as well: the lead's conversation holds it with every mark, so the room keeps it only as the record of the send
  // (its targets, delivery proof and the quote a reply answers) and never draws it a second time.
  withLead?: true;
};

export type RoomSegment = {
  id: string;
  agent: RoomAgent;
  providerSessionId: string | null;
  startedAt: number | null;
  endedAt: number | null;
  speaker: RoomAgentSpeaker;
};

export type RoomHistoryPage = {
  activeSegment: RoomSegment | null;
  activeEntries?: RoomEntry[];
  segments: Array<{ segment: RoomSegment; entries: RoomEntry[]; switchAfter: RoomEntry | null }>;
  nextCursor: string | null;
  timelineAvailable: boolean;
};

// What a message box asks main's room for (contract: the room's @ and role-speech agreement): the team it can @, and a message to some of them.
export type RoomTarget = { seat: string } | { runId: string };
// One seat of the team, the lead first: its name, the model and CLI it runs, and the runs it has going now. billing: an account plan, the API, or the
// allowance of a CLI that is not Claude's.
export type RoomMember = {
  seat: string;
  name: string;
  model: string | null;
  agent: RoomAgent;
  running: Array<{ runId: string; title: string }>;
  lastRunId: string | null;
  billing: 'subscription' | 'api' | Exclude<AgentProvider, 'claude'>;
  // Its one status mark's facts (src/shared/member-state.ts): a run waiting for the owner, a stuck run, its presence; absent is online.
  awaiting?: boolean; stuck?: MemberStuck; presence?: MemberPresence;
};
// The roles marked; a message to nobody (or to the lead) goes the box's own way to the lead. withLead: the lead was marked too and got the
// same message its own way; main records the send once as the lead's as well (RoomEntry.withLead).
export type RoomSendInput = { text: string; images?: string[]; targets: RoomTarget[]; withLead?: true };
export type RoomDeliveryStatus = 'delivered' | 'queued' | 'started' | 'resumed' | 'failed' | 'waiting' | 'withdrawn';
export type RoomDelivery = {
  target: RoomTarget;
  runId: string | null;
  status: RoomDeliveryStatus;
  reason?: string;
  expiresAt?: number;
  blockedBy?: { seat: string; name: string };
  accessNote?: 'scope_required';
};
export type RoomSendResult = { messageId: string; deliveries: RoomDelivery[] };
export type RoomEntriesEvent = { projectId: string; terminalId: string; entries: RoomEntry[] };

export type RoomHistoryApi = {
  history(
    projectId: string,
    terminalId: string,
    cursor?: string | null,
    limit?: number,
  ): Promise<Result<RoomHistoryPage>>;
  members(projectId: string, terminalId: string): Promise<Result<RoomMember[]>>;
  send(projectId: string, terminalId: string, input: RoomSendInput): Promise<Result<RoomSendResult>>;
  withdraw(projectId: string, terminalId: string, messageId: string, target: RoomTarget): Promise<Result<void>>;
  stopAndResume(projectId: string, terminalId: string, runId: string): Promise<Result<void>>;
  entries(projectId: string, terminalId: string): Promise<Result<RoomEntry[]>>;
  onEntries(callback: (event: RoomEntriesEvent) => void): () => void;
};
// The part of the room a message box uses.
export type RoomTalkApi = Pick<RoomHistoryApi, 'send' | 'members'>;
