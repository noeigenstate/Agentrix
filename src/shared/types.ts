import type { CodexPermissions } from './codex-permissions.ts';
import type { AgyPermissions } from './agy-permissions.ts';
import type { ClaudePermissions } from './claude-permissions.ts';
import type { RoleCall } from './role-steps';
import type { MemoryNote } from './memory-steps';
import type { MemberPresence, MemberStuck } from './member-state.ts';
import type { RoomCopy, RoomHistoryApi, TeamChangeAnswer } from './room-types';
import type { MemoryReceipt, TeamMemoryApi } from './team-memory-types';
import type { Phase, RunProgress, RunResult, RunStep } from '../../electron/features/run-steps/run-steps.mjs';
import type { Position, PositionPanes } from '../../electron/shared/positions.mjs';
import type { AgentEvent, AgentProvider, NativeAnswer, NativeHistoryPage, NativeHistoryPageRequest, NativeSettings, NativeSnapshot, NativeTransport, NativeUsage, ShownTarget, SwitchState } from './agent-events';
export type Result<T> = { ok: true; value: T } | { ok: false; error: string };
// A delivery the owner passed or sent back (the review card). submission counts from 1; note is the sent-back text.
export type DeliveryGrade = { projectId: string; terminalId: string; outcome: 'passed' | 'sent-back'; submission: number; note?: string };
export type AgentCommand = { name: string; description: string; source: 'builtin' | 'project' | 'user' | 'skill'; view: 'terminal' | 'reading' };
// messages is exact within 256 KiB, estimated from record density for larger transcripts.
export type ProjectImageMode = 'auto' | 'custom' | 'number';
export type ProjectImageCandidate = { path: string; source: 'icon' | 'readme' | 'asset'; image: string };
export type ProjectImageCandidates = { candidates: ProjectImageCandidate[]; unavailable?: 'ssh' };
export type ProjectLocation = { kind: 'external' } | { kind: 'file' | 'directory'; path: string };
export type Project = {
  id: string; name: string; path: string; branch: string; unread: number; image?: string; imageMode?: ProjectImageMode;
  kind: 'local' | 'ssh'; ssh: { host: string; configFile: string | null } | null;
  lastCompletedAt: number | null;
  sessionId: string | null; status: 'stopped' | 'starting' | 'shell' | 'codex' | 'exited';
  action: AgentActionBrief | null;
  cliActive: boolean; agent: AgentProvider | null; codexActivity: 'unknown' | 'working' | 'complete' | 'interrupted'; shellReady: boolean; codexAvailable: boolean | null; error: string | null;
  terminals: ProjectTerminal[];
  // The newest message of its terminals that waits on the owner (see OwnerDecision).
  awaitingDecision?: OwnerDecision | null;
  // Its lead is two conversations, each in a pane of its own (electron/shared/positions.mjs); absent with the one lead of every other project.
  positions?: PositionPanes | null;
  // What the manager of two positions works on (electron/app/manager-work.cjs); null or absent with one lead.
  work?: ManagerWork | null;
  /** Work the last quit cut off, or that could not go on by itself in time: it waits for goOn (electron/app/carry-on.cjs). */
  heldWork?: { at: number; reason: 'quit' | 'late' } | null;
};
// A message an agent opened with the owner's @ (@主人 / @Owner) that the owner has not answered yet (electron/app/owner-decisions.cjs): its id
// (terminal:<pty>:<entry>, native:<session>:<item>, role:handback:<run> or role:message:<id>), when it came, its paragraph and who said it. Main
// sets it only for a live message, never for history, and clears it once the owner replies. It is no input prompt: the message box stays open.
export type OwnerDecision = { id: string; at: number; excerpt: string;
  speaker?: { kind: 'agent'; role: string; seatId?: string | null; seatName?: string | null; agent?: string | null; model?: string | null; runId?: string | null } };
// One question that waits for the owner, for the list of all projects (electron/app/owner-question-list.cjs): a paragraph of an agent's message that calls the
// owner, as Markdown without the @ word. options: the list under it, as plain texts, the recommended first; empty where it offers none. messageId: as OwnerDecision.id. written: the owner has written in that
// conversation since; it stays a day and does not count. task: the number of the manager's task it is about, null where main does not know it.
export type OwnerQuestion = { id: string; projectId: string; terminalId: string; at: number; text: string; options: string[]; messageId: string; speaker?: OwnerDecision['speaker']; written: boolean;
  task: number | null };
// The tasks handed to the manager, the oldest first, each with the member runs started for it; a run continued or tried again is one part. no: null for the
// work begun before the lead was split and runs that name no task. since: when its state last changed. waiting: never begun. question, objection: the two leads
// are settling it; paused: the owner's Stop of the manager holds it, since then, until the owner resumes it;
// the owner is asked only where `asks` names a question, the oldest OwnerQuestion on it that is open and not written. letter: the newest letter on
// it. files: what its members and the manager itself changed, relative to the project, sorted, 200 at most; fileCount: how many there are; filesPartial: some
// may be missing. unheard: the manager asks it while the owner has the Researcher stopped, so nobody reads it before the owner speaks.
export type WorkPart = { runId: string; seat: string; title: string; state: 'waiting' | 'working' | 'done' | 'failed' | 'stopped'; startedAt: number; endedAt: number | null };
export type WorkTask = { no: number | null; title: string; state: 'waiting' | 'working' | 'question' | 'objection' | 'paused' | 'done' | 'failed'; at: number | null; since: number | null;
  last: { status: string; text: string; at: number; unheard?: boolean } | null; parts: WorkPart[];
  asks: string | null; letter: string | null; files: string[]; fileCount: number; filesPartial?: boolean };
export type ManagerWork = { tasks: WorkTask[] };
// A document, page or video an agent wrote, as its card in the reading view shows it.
export type FileCard = { kind: 'markdown'; path: string; excerpt: string; outside?: boolean } | { kind: 'html'; path: string; picture: string | null } | { kind: 'video'; path: string; url: string } | { kind: 'image'; path: string; picture: string; remote?: boolean };
// The model, effort, fast mode and Ultracode an agent's records show (electron/features/agents/agent-settings.cjs); null: not shown yet.
// fast is 'ultrafast' where the records show ultrafast.
export type AgentSettings = { model: string | null; effort: string | null; fast: FastMode | null; ultracode: boolean | null };
// What an agent spends, as its records show (electron/features/agents/agent-usage.cjs): the service its model is reached
// through, the context it fills, the tokens of this round and of the conversation, and the plan's limits (Codex only).
// input counts the cached part, output the reasoning; null: not known (yet).
export type AgentTokens = { input: number; cached: number; output: number };
// limitsAt: the latest account snapshot; resets: actual reset counts from Codex's official read,
// null when unknown. resetQuery describes the bounded, automatically retried Codex background read.
// A model's output speed: the output tokens of its finished replies over the time those replies took (tool time excluded).
// No samples yet means it has not finished a reply; null (where a rate is optional) means its records cannot be read.
// AgentUsage.model is the main session's model as its latest reply records it, and its rate is that model's.
export type TokenRate = { outputTokens: number; activeMs: number; samples: number; updatedAt: number; partial: boolean };
// A start of Agentrix's own that waits until 10 % of the memory and CPU is free again (electron/features/resources/process-budget.cjs). It starts by itself
// and the owner can stop it: never an input prompt, a decision or a notification. freePercent: how much of what is short was free.
export type ResourceWait = { kind: 'resources'; reason: 'memory' | 'cpu'; freePercent: number | null };
// The computer is short of memory or CPU: set while a start waits for room, or while background work runs and less than the reserve is free
// (then every count may be 0). waiting: how many of each wait.
export type SystemLoad = { reason: 'memory' | 'cpu'; freePercent: number; waiting: { roles: number; conversations: number } };
// done: a dispatched worker that ended cleanly — shown as 已完成 and removed 3 s later; a failure stays until the lead's next round.
// modelUnconfirmed: the worker has not reported its model yet; model is then the one the lead asked for, or null.
// The discussion a run is part of: its id, how many researchers it has, and its question's first 200 characters.
export type DiscussionRef = { id: string; of: number; question: string };
export type AgentCall = {
  agent: string; provider: string | null; model: string | null; modelUnconfirmed?: boolean; effort: string | null; fast: FastMode | null;
  preparing: number; starting?: number; running: number; reviewing: number; tasks: string[]; rate?: TokenRate | null;
  items: { id: string; state: 'starting' | 'preparing' | 'running' | 'reviewing' | 'done'; role: string; title: string;
    startedAt: number | null; endedAt: number | null; viewable: boolean; hidden: boolean; discussion?: DiscussionRef;
  notice?: 'unconfirmed'; resumed?: boolean; controlFailure?: string;
  seat?: SeatId; specialty?: string; seatSource?: 'declared' | 'inferred'; seatName?: string; offTeam?: true; worktree?: string;
  // A temporary replica's base seat and its number 2..4 (seat is then `<base>#<n>`, electron/features/routing/seat-rules.mjs); absent on slot 1.
  baseSeat?: SeatId; replica?: number;
  // A run main judged stuck (src/shared/member-state.ts); absent while it runs normally.
  stuck?: MemberStuck;
  // A live dispatched run whose task waits for the owner's confirmation (its task's `waiting` status); absent otherwise.
  awaiting?: string | boolean | null;
  // A dispatched run held until the computer has room for its process; absent once it starts or is stopped.
  waitingFor?: ResourceWait | null;
  expected: { model: string; effort: string; fast: FastMode } | null;
  // Availability of the call's artifacts. Main owns their paths.
  brief?: boolean; log?: boolean;
  // A dispatched worker that ended badly or never confirmed (skills/agent-dispatch): shown in words instead of a plain state.
  // no-result: a clean exit without the role's handback; detail is then its last words. stoppedBy: who stopped a killed run
  // ('connection': an SSH run its worker ended when the project's connection went away).
  failure?: { reason: 'no-result' | 'unconfirmed' | 'capacity' | 'killed' | 'error' | 'scope' | 'permission' | 'restart-interrupted'; exitCode: number | null;
    // scope: files the worker changed outside the paths it was allowed (skills/agent-dispatch, --allow).
    files?: string[]; refusal?: string; detail?: string; stoppedBy?: 'lead' | 'owner' | 'connection' } | null;
  declared?: { model: string; effort: string | null; fast: FastMode | null }; }[] };
export type CallFileResult =
  | { ok: true; text: string; truncated: boolean }
  | { ok: false; code: 'unavailable' | 'missing' | 'too-large' | 'refused' };
// What the owner typed into a sub-agent's split, accepted for delivery (not yet read by the worker).
export type AgentIntervention = { id: string; callId: string; text: string; at: number; route: 'dispatch' | 'parent'; status: 'queued' | 'delivered' | 'consumed' | 'rejected' | 'unknown'; reason?: string };
export type AgentUsage = { provider: string | null; context: { used: number; window: number } | null; round: AgentTokens | null; total: AgentTokens | null; limits: { minutes: number | null; percent: number; resetsAt: number | null }[]; limitsAt?: number | null; limitsFrom?: string | null; resets?: { left: number | null; total: number | null } | null; resetQuery?: { state: 'loading' | 'ready' | 'unavailable' | 'error'; reason?: string; at?: number }; calls?: AgentCall[]; model?: string | null; rate?: TokenRate | null };
export type RolePermissionsNotice = { projectId: string; terminalId: string; message: string };

// The words typed in a message box and not sent (electron/app/typed-drafts.cjs). missing: how many pictures were with them;
// reading: how many videos, pictures and files of them are being read now; notRead: how many were as the app or the page ended, until the owner attaches again; unread: what is said
// of those by name, or of one that could not be read; stands: why a message that was to go by itself did not: one before it did not go, the conversation was left, or the app or
// the page ended; nobody: they were for members, whom the
// owner has to name again; why: main's reason for each one who refused them, where they are a message that came back; revision: how often the terminal's drafts had
// changed; returned: the messages that wait among the unsent ones, the oldest first; at: when words of an earlier start were kept, as long as they are not in the box.
type KeptWords = { text: string; quote: { who: string; excerpt: string } | null; missing?: number; reading?: number; notRead?: number; unread?: string;
  stands?: 'before' | 'left' | 'restart'; nobody?: true; why?: Readonly<Record<string, string>>;
  // The same of each one who may have it already, empty where main gave no reason.
  doubt?: Readonly<Record<string, string>>;
  // The room's message they are, where a member may have it already: what the room says of that one settles it after a restart too. Records before 1.7.5-beta.13 have none.
  room?: string };
// The box and a message that waits are kept whole. pictures: a file each beside the record, data where the other side does not have it yet; targets: whom it goes to (none: the lead);
// gone: the names of those it was for whom the team has no more.
export type KeptPicture = { name: string; data?: string };
export type KeptTarget = { seat: string; name: string; lead?: true; copy?: RoomCopy };
type KeptWhole = KeptWords & { pictures?: KeptPicture[]; files?: AttachedFile[]; targets?: KeptTarget[]; gone?: string[] };
export type ReturnedDraft = KeptWhole & { id: string };
// id: of words the lead may have already, the one they were sent with, by which main finds them in the agent's saved conversation; of a returned message that is its id.
export type TypedDraft = KeptWhole & { id?: string; revision: number; returned?: ReturnedDraft[]; at?: number };
export type ProjectTerminal = {
  // A terminal the owner opened with 新建终端并分屏 (saved with its record, so it outlives a restart): it always shows
  // its terminal, a CLI started in it included, and Agentrix never turns it into a conversation of its own.
  ownerShell?: boolean;
  // Its restore record keeps a conversation (electron/app/public-state.cjs): a start, a retry included, continues that one.
  savedConversation?: boolean;
  switchState?: SwitchState | null;
  // The lead its opening conversation is about to move to; absent once that move has begun (switchState) or none will.
  leadMovesTo?: AgentProvider;
  mainTurn?: MainAgentTurn | null;
  agentStarting?: boolean;
  nativeMode?: 'codex-native' | NativeTransport | null;
  nativeRuntimeSessionId?: string | null;
  nativePathReason?: string | null;
  agentSettings?: AgentSettings | null;
  agentUsage?: AgentUsage | null;
  action: AgentActionBrief | null;
  task: string;
  taskTitle?: string;
  prompts: PendingPrompt[];
  id: string;
  title: string;
  shell: 'powershell' | 'cmd' | 'bash' | 'zsh';
  sessionId: string | null;
  status: Project['status'];
  cliActive: boolean;
  agent: Project['agent'];
  codexActivity: Project['codexActivity'];
  needsInput: string | null;
  // Its conversation's process is held until the computer has room for it, else null.
  waitingFor?: ResourceWait | null;
  // This terminal's message that waits on the owner's decision, or null (see OwnerDecision).
  awaitingDecision?: OwnerDecision | null;
  shellReady: boolean;
  codexAvailable: boolean | null;
  lastActivityAt: number | null;
  lastCompletedAt: number | null;
  error: string | null;
};
export type Settings = {
  startView: 'decisions' | 'workspace';
  terminalRenderer: 'gpu' | 'dom';
  autoSave: boolean;
  activityPane: boolean;
  closeToTray: boolean;
  explorerCollapsed: boolean;
  hideTreeNoise: boolean;
  fontSize: number;
  terminalFontWeight: 400 | 500 | 600;
  terminalFontFamily: string;
  terminalCjkFontFamily: string;
  userAvatar: string;
  restoreSessions: boolean;
  focusAnimation: 'smooth' | 'system' | 'off';
  uiZoom: number | null;
  language: 'zh' | 'en';
  shortcuts: Partial<Record<
    'search' | 'addProject' | 'voice' | 'overview' | 'decisions' | 'explorer' | 'settings'
    | 'nextProject' | 'previousProject' | 'projectAbove' | 'projectBelow' | 'maximize' | 'fullscreen' | 'newTerminal' | 'removeProject',
    string
  >>;
  guideVersion: string;
  rolePermissionsNoticeSeen: boolean;
  shell: 'powershell' | 'cmd' | 'bash' | 'zsh';
  voiceModel: string;
  // Words the recognizer should favour, separated by commas or new lines; at most 500 characters.
  voiceHotwords: string;
  voiceGpuMode: VoiceGpuMode;
  voiceCorrector: VoiceCorrectorId;
  updateChannel: 'stable' | 'beta';
  // A downloaded update installs itself after a countdown once nothing holds it; only the installed Windows app does it.
  autoUpdate: boolean;
  betaAgreement: string | null;
  codexPermissions: CodexPermissions;
  agyPermissions: AgyPermissions;
  claudePermissions: ClaudePermissions;
  claudeBackgroundTasks: boolean;
};
export type RecentProject = { path: string; name: string; lastOpenedAt: number; exists: boolean };
export type RecentSSH = { host: string; path: string; name: string; lastOpenedAt: number };
export type SSHInfo = { hosts: string[]; configFile: string; configExists: boolean; sshPath: string; source: string };
export type SSHAuthPrompt = { id: string; host: string; message: string; kind: 'secret' | 'confirm' };
export type Workspace = { projects: Project[]; ownerQuestions: OwnerQuestion[]; settings: Settings; warning: string | null; platform: string; version: string; guide: boolean; autoHideTitlebar: boolean;
  rolePermissionsNotice?: RolePermissionsNotice | null;
  systemLoad: SystemLoad | null;
  // macOS and Linux: the shell new local terminals use and whether zsh is installed.
  localShell: { kind: 'bash' | 'zsh'; zsh: boolean } | null;
  // The interface zoom in effect, in percent of the system scale: the chosen one, or what 自动 picked for the window's display.
  uiZoom: number };
// exited: the shell has ended for good. Output it still had on the way can follow, marked alike.
type TerminalOutput = { sessionId: string | null; seq: number; data: string; exited?: boolean };
// cols and rows: the size the PTY has now. sizes: the size each part of data was printed at, from index at on; the first starts at 0
// and the last is cols by rows. Several that start alike were taken one after the other with nothing printed between them.
type TerminalSize = { cols: number; rows: number };
type TerminalSnapshot = TerminalOutput & { first?: boolean; sizes?: ({ at: number } & TerminalSize)[] } & Partial<TerminalSize>;
export type TerminalView = { sessionId: string; viewId: string };
export type TerminalPacket = TerminalOutput & { id: string; replyView?: string; needsAck?: boolean };
// The terminal has this size from here on, also one whose shell has ended. seq numbers it among the session's packets.
// again: another view has left, the size is as it was, and each view that gets this asks for its own size once more.
export type TerminalResize = TerminalSize & { id: string; sessionId: string; seq: number; again?: boolean };
// Names one text on its way to the shell, and no other ever after. Main numbers dictation; a view names its own pastes.
export type PasteId = number | string;
// Text for the view named in replyView to paste. Its write carries pasteId, which main accepts once. An empty text: that paste has
// failed after the view that asked for it left, and the view named tells the owner once.
export type TerminalPaste = { id: string; sessionId: string; text: string; lineBreak: string | null; replyView: string; pasteId: PasteId };
export type TerminalReply = TerminalView & { seq: number; needsAck?: boolean };
// size (bytes) and mtimeMs come with a listing that has them; the remote files dialog leaves their cells empty otherwise.
export type FileEntry = { name: string; path: string; kind: 'directory' | 'file' | 'link'; size?: number; mtimeMs?: number };
// A file or folder that goes with a message: where the agent finds it, on its own computer. size: null for a folder.
export type AttachedFile = { name: string; size: number | null; path: string; folder?: true };
export type RemoteDownload = { savedTo: string; bytes: number; cancelled?: false } | { cancelled: true };
export type FileProgress = {
  projectId: string; text: string; operation?: 'copy' | 'paste' | 'upload' | 'download';
  doneFiles?: number; totalFiles?: number; transferredBytes?: number; totalBytes?: number; currentName?: string;
} | null;
// How a transfer treats a name already taken at its target: 'ask' answers with the conflicts and writes nothing.
export type TransferConflictMode = 'ask' | 'rename' | 'overwrite' | 'skip';
export type TransferConflictItem = { name: string; existingKind: 'file' | 'directory' | 'link'; incomingKind: 'file' | 'directory' };
export type UploadPickResult = { cancelled: true } | { cancelled: false; paths: string[] };
export type RemoteUploadResult = { status: 'done'; uploaded: string[]; skipped: string[]; overwritten: string[]; bytes: number }
  | { status: 'conflict'; conflicts: TransferConflictItem[]; totalFiles: number; totalBytes: number };
export type RemotePasteResult = {
  pasted: string[]; status?: 'done' | 'conflict'; skipped?: string[]; overwritten?: string[];
  conflicts?: TransferConflictItem[]; totalFiles?: number; totalBytes?: number;
};
// A conflict carries a one-time token: the answer sends only the token and the choice, never a local folder.
export type RemoteBatchDownloadResult = { cancelled: true }
  | { cancelled?: false; status: 'done'; targetDir: string; saved: string[]; skipped: string[]; overwritten: string[]; bytes: number }
  | { cancelled?: false; status: 'conflict'; token: string; targetName: string; conflicts: TransferConflictItem[] };
// One offline recognizer: downloaded (ready), downloading, paused (missing) or failed (error).
type VoiceModel = { id: string; label: string; downloadBytes: number; phase: 'missing' | 'downloading' | 'ready' | 'error'; percent: number; error: string | null };
// phase, percent and error describe the model in use (active), or the chosen one before any is downloaded.
export type VoiceModelId = 'sensevoice' | 'qwen3' | 'qwen3-1.7b';
export type VoiceGpuMode = 'auto' | 'cpu';
export type VoiceCorrectorId = 'off' | 'qwen3-0.6b' | 'qwen3-1.7b';
// Where recognition runs: the graphics backend found (with the card's name when known), or the processor and why.
export type VoiceHardwareState = { backend: 'vulkan' | 'metal' | 'cpu'; gpuName: string | null; fallbackReason?: string | null };
// The optional local correction model: the chosen one (choice), the one loaded (active), and its download.
export type VoiceCorrectorState = { phase: 'idle' | 'downloading' | 'ready' | 'error' | 'unavailable'; ready: boolean; percent: number | null; choice: VoiceCorrectorId;
  active: VoiceCorrectorId | null; models: { id: Exclude<VoiceCorrectorId, 'off'>; bytes: number; ready: boolean }[]; error: string | null; downloadBytes: number };
// Light hints for one recognition: the project, a few short words (file names, project terms) and at most 80 characters before the caret.
// progressive: the words go into a text box that can show a draft and swap in the correction later; a terminal never does.
export type VoiceTranscribeOptions = { projectId?: string; hotwords?: string[]; activeFiles?: string[]; beforeCursor?: string; progressive?: boolean };
// pendingCorrectionId: text is the raw draft, and its correction may follow as a voice:corrected event with this id.
export type VoiceTranscript = { text: string; rawText?: string; corrected?: boolean; fallbackReason?: string; pendingCorrectionId?: string };
export type VoiceCorrectedEvent = { id: string; text: string; rawText: string; corrected: boolean; fallbackReason?: string };
export type VoiceState = { phase: 'missing' | 'downloading' | 'ready' | 'transcribing' | 'error'; ready: boolean; percent: number; error: string | null; model: string; downloadBytes: number;
  choice: string; active: string | null; models: VoiceModel[]; hardware?: VoiceHardwareState; corrector?: VoiceCorrectorState };
export type DirectoryListing = { path: string; entries: FileEntry[]; total: number; nextOffset: number | null };
export type MentionFile = { path: string; kind: 'file' | 'dir' };
export type GitChange = { path: string; index: string; worktree: string; originalPath: string | null; submodule: boolean; conflict: boolean; untracked: boolean };
export type GitStatus = { repository: boolean; branch: string; head: string; detached: boolean; unborn: boolean; upstream: string | null; ahead: number | null; behind: number | null; files: GitChange[]; total: number; staged: number; unstaged: number; conflicts: number; truncated: boolean };
export type GitCommit = { hash: string; parents: string[]; author: string; date: string; refs: string; subject: string };
export type GitHistory = { commits: GitCommit[]; nextOffset: number | null };
// One step an agent took (a tool call). The card shows the brief form; a review card reads the whole list for its checks.
type AgentActionKind = 'edit' | 'command' | 'read' | 'search' | 'web' | 'skill' | 'mcp' | 'agent' | 'other';
// role: a conductor role or project record call and the arguments it named, where its source gave them (src/shared/role-steps.ts).
// memory: a project memory call and the note it named, where its source gave them (src/shared/memory-steps.ts).
export type AgentActionBrief = { kind: AgentActionKind; tool: string; target: string; detail: string; done: boolean; failed?: boolean; output?: string;
  phrase?: string; object?: string; written?: string[]; role?: RoleCall; memory?: MemoryNote };
export type MainAgentTurn = { state: Project['codexActivity']; updatedAt: number | null; background: { text: string; summary: string; count: number; at: number } | null };
// state: delivered — the CLI has it and reads it at its next pause; queued — Agentrix still holds it, so it goes when the turn ends.
export type PendingPrompt = { id: string; text: string; summary: string; state: 'queued' | 'delivered' | 'working'; at: number };
// One message or tool call of an agent's conversation, for the reading view.
// queued: a message Claude Code holds in its queue until it takes it up, never shown as a message itself.
// cancelled: a retired queue receipt. undeliveredAt: a resume lost this message and the reader offers it again.
// receivedAt: a queued message's confirmed handoff, separate from the time it was sent.
// clientMessageId: a child feed's main-confirmed owner control identity, never a text match.
// Main-owned channel provenance for child messages. Missing planner identity stays unknown; text never identifies a sender.
export type ConversationSender = { kind: 'owner' | 'system' } | { kind: 'planner'; agent: AgentProvider | null; model: string | null };
// A picture Codex generated: where it was saved, its prompt, and its copy in the project (copied, a path from the project's
// folder) or a line on that copy (copyNote: being made, or why it could not be). deferred: not read back yet; the reader
// asks for it (an older picture of a resumed SSH conversation).
export type GeneratedPicture = { path: string; prompt: string; copied?: string; copyNote?: string; deferred?: boolean };
export type ConversationEntry = {
  clientMessageId?: string; sender?: ConversationSender; timeline?: { turn: { id: string; at: number; user?: string }; tools?: { id: string; at: number } };
  id: string; at: number; receivedAt?: number; role: 'user' | 'assistant' | 'tool'; text?: string; original?: string;
  answer?: boolean; queued?: boolean; cancelled?: boolean; undeliveredAt?: number; undeliveredReplaced?: boolean; omitted?: boolean; images?: string[];
  generated?: GeneratedPicture; tool?: AgentActionBrief & { failed: boolean };
  // A message Agentrix typed in for the lead (a role or CI notice); the conversation hides it.
  internal?: true;
  // The owner sent this message while the lead's turn ran, and that turn took it: it opens no round of its own. Set only where the source names the turn
  // (a native session's events); a terminal's record and a resumed Claude transcript name none.
  joined?: true;
  // The model an agent's reply or step was spoken by, as its record names it; absent when the record names none.
  model?: string;
  // Main found a paragraph that opens with the owner's @ (@主人 / @Owner) in this reply: the window marks that paragraph.
  mentionsOwner?: true;
  // A line Agentrix tells about the session (a compaction, a dropped result, a global rules file, a change of sign-in): no one's words, so the feed
  // draws it as a quiet line of its own between the turns, with no speaker, mark or model.
  notice?: true;
  // What the two positions said to each other: a notice too, drawn as a line that unfolds to the letter.
  letter?: Letter;
};
// A letter between the two positions, as both conversations show it (electron/features/native-session/letters.cjs). no: its own number; task: that of the task it is about.
export type Letter = { no: number | null; from: Position; to: Position; kind: 'task' | 'change' | 'word' | 'report' | 'question' | 'objection'; title: string; text: string;
  task: number | null; status: string | null; at: number | null };
// main's answer to splitting the lead or joining the two again; reason is a sentence for the owner.
export type PositionsAnswer = { ok: true } | { ok: false; reason: string };
type GitDiffLine = { type: ' ' | '+' | '-' | '\\'; text: string };
export type GitHunk = { header: string; oldStart: number; oldLines: number; newStart: number; newLines: number; lines: GitDiffLine[]; patch: string };
export type GitDiff = { repository: boolean; binary: boolean; text: boolean; added: number; removed: number; hunks: GitHunk[]; patch: string };
export type GitCommitFiles = { files: { path: string; status: string; originalPath: string | null }[]; total: number; truncated: boolean };
export type FilePageRequest = number | { byteStart: number } | { byteEnd: number };
type TextPage = { index: number; count: number; byteStart: number; byteEnd: number; encoding: string; bom: number; pageBytes: number };
export type Distribution = 'development' | 'installed' | 'portable' | 'macos' | 'linux';
// What the automatic install of a downloaded version does or waits for. installAt: only during the last 10 seconds, when it installs; 'idle': the 30 seconds before.
export type AutoUpdateState = { installAt: number } | { waitingFor: 'idle' | 'work' | 'question' | 'unsaved' | 'picture' | 'dialog' | 'cancelled' } | { waitingFor: 'postponed'; until: number };
// autoFailed: the automatic install of this version did not work. autoRetryAt: when it is tried again; without it the owner has to start it. checkedAt: when the last check got its answer.
// restarting: the app is about to close for the update, so the window covers itself.
export type AppUpdateState = {
  supported: boolean; currentVersion: string; distribution: Distribution; channel: 'stable' | 'beta'; agreementVersion: string; agreed: boolean;
  status: 'unavailable' | 'idle' | 'checking' | 'current' | 'downloading' | 'ready' | 'error'; version: string | null; percent: number; error: string | null;
  autoFailed?: boolean; autoRetryAt?: number; checkedAt: number | null; auto: AutoUpdateState | null; restarting: boolean;
};
// Worker seats follow accepted routing. The lead uses its launch seat.
export type SeatId = string;
// A seat's fast setting: off, fast, or ultrafast (only on a model whose list row has ultrafast: true).
export type FastMode = boolean | 'ultrafast';
export type Seat = {
  model: string; effort: string; fast?: FastMode; ultracode?: boolean;
};
export type SeatMap = Record<string, Seat>;
export type SeatRole = { id: SeatId; name: string; duty: string; detail: string; outputs: string };
export type RoleKind = 'lead' | 'reviewer' | 'author' | 'member';
// A role's definition: one free description and one of three access tiers enforced at dispatch.
export type RoleAccess = 'read' | 'scoped' | 'all';
export type RoleDefinition = { description: string; access: RoleAccess };
export type TeamRole = SeatRole & {
  kind: RoleKind; source: 'builtin' | 'library' | 'custom'; from?: SeatId;
  enabled: boolean; fresh: boolean; locked: ('enabled' | 'fresh' | 'text' | 'copy')[];
  defaultEnabled?: boolean; defaultFresh?: boolean; inherits?: SeatId; defaultSeat?: Seat; definition?: RoleDefinition;
  // A role Agentrix no longer ships, kept for a project that still uses it: the shipped role that took its work over.
  deprecated?: { replacement: SeatId };
  // Whether the member can take work now (src/shared/member-state.ts); absent means online.
  presence?: MemberPresence;
};
// duty and outputs are the pre-definition text, still read from older files.
export type RoleConfig = Partial<Seat> & {
  enabled?: boolean; fresh?: boolean; from?: SeatId; name?: string; duty?: string; outputs?: string; definition?: RoleDefinition;
};
export type SeatModel = {
  model: string; label: string; family: AgentProvider; efforts: string[]; defaultEffort?: string;
  fast: boolean; ultrafast?: boolean; fastReason?: 'unsupported' | 'unknown' | 'agent-tool'; rank: 1 | 2 | 3; available: boolean; reason?: string;
  source: 'alias' | 'live' | 'cached' | 'custom'; listed?: boolean; isDefault?: boolean;
};
// Why a saved seat cannot run right now, or why a setting was adjusted (fast mode only).
export type CliInstallState = 'ready' | 'missing' | 'unknown' | 'outdated' | 'incomplete' | 'refused';
export type SeatIssue = { slot: string } & (
  | { code: 'cli-missing' | 'cli-unknown' | 'cli-outdated' | 'cli-incomplete' | 'cli-refused' | 'auth-required' | 'catalog-loading' | 'catalog-empty' | 'catalog-error';
      family: AgentProvider; reason?: string }
  | { code: 'model-unlisted'; family?: AgentProvider; model?: string; substitute?: string }
  | { code: 'effort-unsupported'; family?: AgentProvider; model?: string; effort?: string; efforts?: string[]; substitute?: string }
  | { code: 'fast-unsupported'; substitute: FastMode }
);
// order: the team cards after the lead as the owner arranged them; roles it does not list follow in shipped order.
// How researchers discuss one question together. One model without a count is everyone's; else each has one and their sum is the number. No effort: the model's default.
export type DiscussionModel = { model: string; effort?: string; count?: number };
export type DiscussionSetting = { count?: number; members?: SeatId[]; models?: DiscussionModel[] };
export type RoutingConfig = { roles: Record<SeatId, RoleConfig>; conductor?: boolean; order?: SeatId[]; discussion?: DiscussionSetting };
export type RoutingAction = 'apply' | 'keep' | 'overwrite';
export type RoleRuleCode = 'invalid-role' | 'role-text' | 'lead-locked';
export type RoutingFlag = {
  code: 'expensive-model' | 'fast-on' | 'high-effort' | 'unlisted-model' | 'custom-text';
  role: SeatId; text?: string;
};
export type RoutingRoleState = {
  enabled: boolean; fresh: boolean; model?: string; effort?: string; fast: FastMode; ultracode?: boolean; from?: SeatId;
  custom?: Pick<SeatRole, 'name' | 'duty' | 'outputs'>;
};
export type RoutingRoleChange = {
  role: SeatId; source: TeamRole['source']; status: 'added' | 'removed' | 'changed';
  before: RoutingRoleState | null; after: RoutingRoleState | null;
};
// A depth or speed the role's model no longer offers, and what runs in its place.
export type RoutingAdjustment = {
  role: SeatId; model: string; effort?: { from: string; to: string }; fast?: { from: FastMode; to: FastMode };
};
// A role that cannot start: `value` stands in its `field` and means nothing, or is a depth its `model` no longer offers (`efforts` are those it does).
export type RoutingStop = { role: SeatId; field: 'model' | 'effort' | 'fast'; value: string; model?: string; efforts?: string[] };
// noModel: roles whose depth or speed is ignored because no model stands beside it; they run on their default.
export type RoutingReview = {
  digest: string; reason: 'new-on-machine' | 'changed'; config: RoutingConfig;
  changes: { role: SeatId; field: string; from: unknown; to: unknown }[];
  roleChanges: RoutingRoleChange[];
  flags: RoutingFlag[]; ignored: string[]; noModel?: SeatId[]; stopped?: RoutingStop[]; adjusted?: RoutingAdjustment[];
};
export type RoutingSource = {
  layer: 'file' | 'accepted' | 'local' | 'template'; state: 'trusted' | 'pending' | 'rejected' | 'invalid' | 'absent';
  remote: boolean; path: '.agentrix/routing.json' | null; digest: string | null;
  raw?: string; actions: RoutingAction[]; notice?: 'file-deleted' | 'invalid-template' | 'invalid-local';
  error?: {
    code: 'too-large' | 'too-deep' | 'bad-utf8' | 'bad-json' | 'unknown-key' | 'newer-version' | 'link' | 'not-file' | 'bad-format'
      | 'chain-limit' | 'role-definition' | 'role-card-too-large' | 'seat-map-too-large' | 'ssh-guide-too-large' | RoleRuleCode;
    field?: string;
    role?: SeatId;
    bytes?: number;
    limit?: number;
    message: string;
  };
  review?: RoutingReview;
};
export type SeatsInfo = {
  // The seats of the two positions; null or absent with one lead.
  positions?: Record<Position, SeatId> | null;
  conductor: boolean;
  seats: SeatId[];
  // roles follow the active order; shippedOrder lists the built-in and library roles in their shipped order.
  roles: TeamRole[];
  shippedOrder?: SeatId[];
  lead: SeatId;
  leadAgent: AgentProvider | null;
  // The program each pane's saved conversation goes on with, by pane; a pane whose lead the owner chose on another CLI since has none.
  savedLeads?: Partial<Record<string, AgentProvider>>;
  // The CLIs not found yet whose first look still runs; leadPending: that look may still change the default lead.
  looking?: AgentProvider[];
  leadPending?: boolean;
  leads: Partial<Record<AgentProvider, Seat | null>>;
  authors: SeatId[];
  fresh: SeatId[];
  defaults: SeatMap;
  template: RoutingConfig;
  config: RoutingConfig | null;
  effective: SeatMap;
  current: SeatMap | null;
  currentRoles: TeamRole[] | null;
  routing: RoutingSource;
  catalog: SeatModel[];
  installed: Record<AgentProvider, boolean>;
  cliStates?: Partial<Record<AgentProvider, CliInstallState>>;
  issues: SeatIssue[];
  // When each family's model list was last read (null: never).
  catalogAt: Record<AgentProvider, number | null>;
  catalogErrors?: Partial<Record<AgentProvider, 'auth_required' | 'cli_required' | 'cli_outdated' | 'no_models' | 'probe_failed'>>;
  catalogPending?: Partial<Record<AgentProvider, boolean>>;
  // In an SSH project, why the server cannot run a CLI whose seats it checks (Claude Code), in the server's words.
  remoteRefusals?: Partial<Record<AgentProvider, string>>;
  // Beside an SSH project's own answer, what the template is edited against: this computer's.
  thisComputer?: Pick<SeatsInfo, 'roles' | 'shippedOrder' | 'defaults' | 'template' | 'effective' | 'issues' | 'catalog' | 'installed' | 'cliStates'
    | 'catalogAt' | 'catalogErrors' | 'catalogPending'>;
  // Seats whose default moved to a newer model, reported once.
  defaultsMoved?: { seat: string; from: string; to: string }[];
};
export type SeatsSaveError = {
  ok: false;
  code: 'unknown-seat' | 'invalid-model' | 'invalid-effort' | 'fast-not-allowed' | 'ultracode-not-allowed'
    | NonNullable<RoutingSource['error']>['code'] | 'file-changed' | 'file-unwritable' | 'action-unavailable';
  seat?: string;
  role?: SeatId;
  field?: string;
  bytes?: number;
  limit?: number;
  message: string;
};
// Where the Claude Code a session runs was found (claude-runtime/BOUNDARY.md); `fileShown` writes home as ~.
export type ClaudeVia = 'path' | 'npm' | 'platform-package' | 'local-bin' | 'claude-local' | 'winget' | 'registry-path' | 'system';
export type ClaudeFound = { version: string | null; via: ClaudeVia; fileShown: string };
// `claude` is what the terminal runs (version, via, fileShown). Installed also covers one that cannot run natively:
// `reason` says why (too_old, or its check's timeout, failed or unreadable), and `incomplete` an npm install without its
// native program (never installed again by npm: the connection test says what to do). `notice` with `native` describes
// the other, newer one the native path runs.
export type ClaudeAgentState = { installed: boolean } & Partial<ClaudeFound> & {
  reason?: 'too_old' | 'timeout' | 'failed' | 'unreadable'; incomplete?: true; notice?: 'cli_split_versions'; native?: ClaudeFound };
// Why something is not as expected (C-1, electron/shared/reason.cjs): a code whose words src/shared/reason-words holds.
export type Reason = { code: string; params?: Record<string, string | number | boolean | null>; detail?: string; stage?: string; source: string; observedAt: number };
// Where the Codex a session runs was found (codex-runtime/BOUNDARY.md); `fileShown` writes home as ~.
export type CodexVia = 'path' | 'npm-shim' | 'npm-vendor' | 'npm-hoisted' | 'npm-prefix' | 'registry-path' | 'official-installer' | 'winget' | 'system'
  | 'scoop' | 'chocolatey' | 'volta' | 'bun' | 'pnpm' | 'yarn' | 'nvm' | 'fnm' | 'vscode-extension' | 'registry' | 'drive-scan';
// An installed Codex says how it was found; `version` is null and `reason` says why when its check printed none. One
// not found keeps the reason, which says where the search looked, and `scan` whether the local drives are being
// searched ('running'), were, all of them ('done'), or only in part ('partial'). Before the first search only
// `installed` is known.
export type CodexAgentState = { installed: boolean; version?: string | null; via?: CodexVia; fileShown?: string; reason?: Reason; scan?: 'running' | 'done' | 'partial' };
export type AgyAgentState = { installed: boolean; version?: string | null; fileShown?: string; reason?: 'not_found' | 'unreadable' | 'too_old' | null };
export type AgentsState = { codex: CodexAgentState; claude: ClaudeAgentState; agy: AgyAgentState; npm: boolean; installing: AgentProvider | null; message: string; error: string };
// A CLI's published release and the owner's update (electron/features/updates/cli-updates.cjs). `check` is 'off' in isolated
// profiles and 'unsupported' for a CLI with no published version to read; `error` and `command` are a failed or refused update.
export type CliUpdate = { check: 'off' | 'unsupported' | 'pending' | 'checking' | 'done' | 'failed'; latest: string | null; checkedAt: number | null;
  updating: boolean; error: string | null; command: string | null; message: string | null };
export type CliUpdatesState = Record<AgentProvider, CliUpdate>;
export type FilePreview = { path: string; name: string; size: number; modifiedAt: number; revision: string } & (
  { kind: 'text'; content: string; page: TextPage } | { kind: 'unsupported'; reason: string }
  | { kind: 'image' | 'video'; mimeType: string; url: string; previewId: string }
  | { kind: 'html' | 'markdown'; content: string; page: TextPage; url: string; previewId: string }
);
// An open file on disk against the revision last read of it; unknown while it cannot be looked at (its SSH project is not connected). remote: looked at over SSH.
export type FileState = { state: 'same' | 'changed' | 'missing' | 'unknown'; remote: boolean };
// What the macOS menu bar's Agentrix menu asks the window to do.
export type MenuCommand = 'addProject' | 'settings' | 'installUpdate';
export type ConnectionTest = {
  checkedAt: number;
  // `error` is Anthropic's own reason for refusing the key, with the key removed.
  key: { status: 'ok' | 'missing' | 'invalid' | 'forbidden' | 'rate_limited' | 'unreachable' | 'error'; detail: string | null; latencyMs: number | null; error?: string | null };
  models: string[] | null;
  // The key may not list models yet still works (a free token count answered); `modelsError` is Anthropic's reason,
  // `unavailableModel` the model the count asked about when the key may not use it.
  modelsForbidden?: boolean; modelsError?: string | null; unavailableModel?: string;
  // A missing CLI says why: none found, or the file `found` whose version check timed out (after `elapsedMs`), failed
  // (`error`) or printed no version. None found says where it looked (`pathFolders` on PATH, the install folders
  // `searched`) and names an npm package found without its native program (`incomplete`). One found says where
  // (`via`, `fileShown`); when the terminal's copy is too old the native path runs another (`notice`), still ok, and
  // `split` describes the terminal's.
  cli: { status: 'ok' | 'missing' | 'too_old'; version: string | null; required: string;
    reason?: 'not_found' | 'timeout' | 'failed' | 'unreadable'; found?: string; error?: string; elapsedMs?: number;
    pathFolders?: number; searched?: string[]; incomplete?: string;
    via?: ClaudeVia; fileShown?: string; notice?: 'cli_split_versions'; split?: { terminal: ClaudeFound } };
  // `reported` is what Claude Code named in place of the key: a value it is known to report, or 'unknown' for any
  // other, which is never echoed; `detail` says why
  // billing is not this key or could not be read, as a Chinese template and its values the view translates.
  billing: { status: 'ok' | 'mismatch' | 'unknown'; source: string | null;
    reported?: { apiKeySource: string | null; tokenSource: string | null }; detail?: { text: string; values: Record<string, string | number> } };
  // What a new session is billed to: the saved key, or Claude Code's own sign-in while the key cannot be used (reason).
  path: 'api' | 'subscription' | null; reason: string | null;
};
// The native composer can read the current options with an empty patch and change Codex permissions.
export type NativeRunOptionsPatch = {
  permissions?: Settings['codexPermissions'];
};
export type NativeRunOptions = { model: string | null; effort: string | null; fast: FastMode; permissions?: Settings['codexPermissions'] };
export type NativeHistorySession = { id: string; title: string | null; at: number | null };
// A page of the pane's earlier conversations, newest first; nextCursor asks the same session for the next one.
export type NativeHistoryList = { sessions: NativeHistorySession[]; nextCursor: string | null };
// busy: something of the conversation runs or waits. gone: the chosen one is no longer there, or not this pane's. The pane stays as it was.
export type NativeHistoryRefusal = { ok: false; code: 'history_busy' | 'history_gone' | 'history_failed'; error: string };
export type BillingConnection = { kind: 'api' | 'subscription' | 'none' | 'unknown'; active?: boolean; source: string | null; observedAt: number | null };
type ConnectedUsage = Omit<NativeUsage, 'agents'> & { apiRecords: boolean; agents: Record<AgentProvider, NativeUsage['agents'][AgentProvider] & {
  connection: BillingConnection; next: { path: 'api' | 'native' | null; reason: string | null };
}> };
type Bridge = {
  // The lead as two conversations, or as one again. Absent in a build without positions.
  leadPositions?: { split(projectId: string): Promise<PositionsAnswer>; join(projectId: string): Promise<PositionsAnswer> };
  // Stops the Engineering Manager and every member it started, also while its own turn is over. Answers once the stop is kept and each was asked, not once
  // each has ended; an error names in the owner's words what did not stop.
  stopManager(projectId: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** The owner's click on “Go on”: every conversation of the project that waits since the last quit goes on with its work. */
  goOn(projectId: string): Promise<{ ok: true } | { ok: false; error: string }>;
  // Lets one task of the manager that a Stop paused go on, by its number; the other paused ones stay so. One that is not paused is left as it is.
  resumeTask(projectId: string, no: number): Promise<{ ok: true } | { ok: false; error: string }>;
  // The pane's earlier conversations, before the segment that runs now (src/features/room).
  room: RoomHistoryApi;
  nativeSession: {
    // Which of these files, attached to messages of the owner's in the terminal's conversation, are gone. It says nothing of any other path, nor of an SSH project's or an
    // offline folder's.
    goneFiles?(terminalId: string, paths: readonly string[]): Promise<Result<string[]>>;
    // Whether the pane's message box holds a draft (words, pictures or an unsent message) and whether the owner is in it. Main keeps the process of
    // such a session. The window tells it when it changes, and once for each card after a load.
    composer(terminalId: string, state: { draft: boolean; focused: boolean }): Promise<Result<void>>;
    // Those kept for each terminal, with when and whether it goes on with a conversation, and when this app started; the ones a box holds now (null: none), on disk before anything asked for after it, with the names of the pictures main has of the terminal then; and the terminals the owner closed.
    typedDrafts?(): Promise<Result<{ started: number; kept: Array<[string, TypedDraft & { at: number; talked: boolean }]> }>>;
    keepTyped?(terminalId: string, typed: TypedDraft | null): Promise<Result<string[]>>;
    onDraftsClosed?(listener: (terminalId: string) => void): () => void;
    start(terminalId: string, options: { agent: AgentProvider; resume?: boolean }): Promise<Result<{ runtimeSessionId: string }>>;
    resume(terminalId: string, options: { agent: AgentProvider; sessionId?: string }): Promise<Result<{ runtimeSessionId: string }>>;
    openPrevious(terminalId: string, changeId: number): Promise<Result<string>>;
    history(terminalId: string, agent: AgentProvider): Promise<Result<NativeHistorySession[]>>;
    history(terminalId: string, agent: AgentProvider, options: { runtimeSessionId: string; cursor?: string }): Promise<Result<NativeHistoryList> | NativeHistoryRefusal>;
    // Goes back to an earlier conversation. The one the pane has stays until the chosen one is ready.
    openHistory(terminalId: string, runtimeSessionId: string, id: string): Promise<Result<{ runtimeSessionId: string }> | NativeHistoryRefusal>;
    remoteModels(terminalId: string, agent: AgentProvider): Promise<Result<Pick<SeatModel, 'model' | 'label' | 'efforts' | 'defaultEffort' | 'fast' | 'ultrafast' | 'isDefault'>[]>>;
    send(terminalId: string, runtimeSessionId: string, clientMessageId: string, text: string, images?: string[], shown?: ShownTarget): Promise<Result<unknown>>;
    // keepQueue: stop only the reply in hand and let the queued messages go on (a queued card's 立刻发); without it the queue is cleared too.
    interrupt(terminalId: string, runtimeSessionId: string, options?: { keepQueue?: boolean } | { takeBack: string }): Promise<Result<unknown>>;
    stop(terminalId: string, runtimeSessionId: string): Promise<Result<unknown>>;
    answer(terminalId: string, runtimeSessionId: string, requestId: string, answer: NativeAnswer): Promise<Result<unknown>>;
    snapshot(terminalId: string): Promise<Result<NativeSnapshot | null>>;
    // Earlier events of a session whose snapshot held only its tail; an older main has none.
    historyPage?(terminalId: string, runtimeSessionId: string, request: NativeHistoryPageRequest): Promise<Result<NativeHistoryPage>>;
    commands(terminalId: string, runtimeSessionId: string): Promise<Result<AgentCommand[]>>;
    runOptions(terminalId: string, runtimeSessionId: string, patch: Pick<NativeRunOptionsPatch, 'permissions'>): Promise<Result<NativeRunOptions> | { ok: false; code: 'routing-owned'; error: string }>;
    newConversation(terminalId: string, runtimeSessionId: string, options?: { stopMembers?: boolean }):
      Promise<Result<{ runtimeSessionId: string }> | { ok: false; code: 'members-working'; count: number; error: string }>;
    shell(terminalId: string, runtimeSessionId: string, clientMessageId: string, command: string): Promise<Result<{ exitCode: number | null }>>;
    onEvent(listener: (event: AgentEvent) => void): () => void;
    onUsageChanged?(listener: (change: { projectId: string }) => void): () => void;
    getSettings(): Promise<Result<NativeSettings>>;
    setSettings(patch: Partial<NativeSettings>): Promise<Result<NativeSettings>>;
    keySave(key: string): Promise<Result<{ saved: boolean }>>;
    keyClear(): Promise<Result<{ saved: boolean }>>;
    keyStatus(): Promise<Result<{ saved: boolean }>>;
    usage(projectId?: string): Promise<Result<ConnectedUsage>>;
    testConnection(projectId?: string): Promise<Result<ConnectionTest>>;
  };
  getState(): Promise<Result<Workspace>>;
  getAgents(): Promise<Result<AgentsState>>;
  installAgent(agent: AgentProvider): Promise<Result<AgentsState>>;
  openNode(): Promise<Result<void>>;
  onAgents(callback: (state: AgentsState) => void): () => void;
  getCliUpdates(): Promise<Result<CliUpdatesState>>;
  checkCliUpdates(): Promise<Result<CliUpdatesState>>;
  updateCli(agent: AgentProvider): Promise<Result<CliUpdatesState>>;
  onCliUpdates(callback: (state: CliUpdatesState) => void): () => void;
  getUpdateState(): Promise<Result<AppUpdateState>>;
  checkForUpdates(): Promise<Result<AppUpdateState>>;
  setUpdateChannel(channel: 'stable' | 'beta', agreementVersion?: string): Promise<Result<AppUpdateState>>;
  installUpdate(): Promise<Result<boolean>>;
  cancelAutoUpdate(): Promise<Result<void>>;
  // 0 takes a delay or a cancel back.
  postponeAutoUpdate(hours: 0 | 1 | 2 | 6 | 12): Promise<Result<void>>;
  // Once per change of `restarting` to true, when the window is covered and all the owner did before is with main. Without it, no update starts.
  confirmRestartCover(): Promise<Result<void>>;
  openDownloadPage(): Promise<Result<void>>;
  openProjectPage(page: 'releases' | 'docs' | 'license' | 'notices' | 'repository'): Promise<Result<void>>;
  onUpdateState(callback: (state: AppUpdateState) => void): () => void;
  addProjects(): Promise<Result<string[]>>;
  takeLaunchProject(): Promise<Result<string | null>>;
  getRecentProjects(): Promise<Result<RecentProject[]>>;
  addRecentProject(folder: string): Promise<Result<string>>;
  forgetRecentProject(folder: string): Promise<Result<RecentProject[]>>;
  clearRecentProjects(): Promise<Result<RecentProject[]>>;
  getRecentSSH(): Promise<Result<RecentSSH[]>>;
  forgetRecentSSH(host: string, folder: string): Promise<Result<RecentSSH[]>>;
  clearRecentSSH(): Promise<Result<RecentSSH[]>>;
  addSSHProject(input: { host: string; path: string; name?: string }): Promise<Result<string>>;
  getSSHInfo(): Promise<Result<SSHInfo>>;
  getSSHAuth(): Promise<Result<SSHAuthPrompt[]>>;
  answerSSHAuth(id: string, answer: string | null): Promise<Result<void>>;
  onSSHAuth(callback: (prompts: SSHAuthPrompt[]) => void): () => void;
  removeProject(id: string): Promise<Result<boolean>>;
  reorderProjects(ids: string[]): Promise<Result<void>>;
  setProjectImage(projectId: string, image: string, mode?: ProjectImageMode): Promise<Result<void>>;
  listProjectImageCandidates(projectId: string): Promise<Result<ProjectImageCandidates>>;
  reorderTerminals(projectId: string, ids: string[]): Promise<Result<void>>;
  acknowledge(id: string): Promise<Result<void>>;
  // The owner's call on a delivery, kept for the model dashboard; the main process adds the agent, model and session.
  gradeDelivery(grade: DeliveryGrade): Promise<Result<void>>;
  // Opens the model dashboard window, or focuses it when it is already open.
  openDashboard(): Promise<Result<void>>;
  settings(patch: Partial<Settings>): Promise<Result<void>>;
  listDirectory(id: string, relativePath?: string, offset?: number): Promise<Result<DirectoryListing>>;
  findFiles(projectId: string, query: string): Promise<Result<MentionFile[]>>;
  gitStatus(id: string): Promise<Result<GitStatus>>;
  gitHistory(id: string, offset?: number): Promise<Result<GitHistory>>;
  gitFiles(id: string, hash: string): Promise<Result<GitCommitFiles>>;
  gitDiff(id: string, path: string, options?: { staged?: boolean; untracked?: boolean }): Promise<Result<GitDiff>>;
  gitApply(id: string, patch: string, options?: { path?: string; reverse?: boolean; cached?: boolean }): Promise<Result<{ applied: boolean }>>;
  // deletes: the file is new to Git, so reverting takes it off the disk.
  confirmGitRevert(id: string, path: string, count: number, deletes: boolean): Promise<Result<boolean>>;
  createEntry(id: string, directory: string, name: string, kind: 'file' | 'directory'): Promise<Result<{ path: string; kind: string }>>;
  renameEntry(id: string, relative: string, name: string): Promise<Result<{ path: string }>>;
  deleteEntries(id: string, paths: string[]): Promise<Result<{ deleted: string[] }>>;
  copyEntries(id: string, paths: string[]): Promise<Result<{ count: number; superseded?: boolean }>>;
  copyPaths(id: string, paths: string[], format: 'absolute' | 'relative'): Promise<Result<{ count: number; superseded?: boolean }>>;
  revealEntry(id: string, path: string): Promise<Result<void>>;
  revealPath(id: string, path: string): Promise<Result<void>>;
  // Without options the paste renames on a name clash and answers { pasted } only.
  pasteEntries(id: string, directory: string, options?: { conflict?: TransferConflictMode }): Promise<Result<RemotePasteResult>>;
  fileTreeFocus(id: string, focused: boolean): void;
  // While the settings page records a shortcut, main lets every key reach the page.
  shortcutRecording(active: boolean): void;
  getFileProgress(): Promise<Result<FileProgress>>;
  onFileProgress(callback: (progress: FileProgress) => void): () => void;
  cancelFileOperation(): Promise<Result<void>>;
  getVoiceState(): Promise<Result<VoiceState>>;
  prepareVoice(): Promise<Result<VoiceState>>;
  warmVoice(): Promise<Result<void>>;
  transcribe(audio: ArrayBuffer | Uint8Array, options?: VoiceTranscribeOptions): Promise<Result<string | VoiceTranscript>>;
  // Recognition while the owner is still talking: each finished phrase goes as a segment, the rest at the end.
  transcribeVoiceSegment?(sessionId: string, seq: number, audio: ArrayBuffer | Uint8Array, options?: VoiceTranscribeOptions): Promise<Result<{ sessionId: string; seq: number; text: string }>>;
  finishVoiceSession?(sessionId: string, tailAudio: ArrayBuffer | Uint8Array | null, options?: VoiceTranscribeOptions): Promise<Result<VoiceTranscript>>;
  cancelVoiceSession?(sessionId: string): Promise<Result<boolean>>;
  onVoiceState(callback: (state: VoiceState) => void): () => void;
  prepareVoiceCorrector?(id?: VoiceCorrectorId): Promise<Result<VoiceState>>;
  cancelVoiceCorrector?(): Promise<Result<VoiceState>>;
  onVoiceCorrected?(callback: (event: VoiceCorrectedEvent) => void): () => void;
  // Ends once the shell has taken the text; fails when it did not: the text is empty or more than a remote shell takes at once, its views
  // or its session went away first, its connection is not ready or refuses it, the write failed, or two seconds went by.
  pasteTerminal(id: string, text: string, sessionId: string): Promise<Result<void>>;
  // only: hand the callback one terminal's session alone (as onTerminalData).
  onTerminalPaste(callback: (packet: TerminalPaste) => void, only?: { id: string; sessionId: string | null }): () => void;
  readFile(id: string, relativePath: string, page?: FilePageRequest): Promise<Result<FilePreview>>;
  fileState(id: string, relativePath: string, revision: string): Promise<Result<FileState>>;
  saveFile(id: string, relativePath: string, pageIndex: number, revision: string, content: string): Promise<Result<FilePreview>>;
  confirmEditorClose(filename: string): Promise<Result<'save' | 'discard' | 'cancel'>>;
  editorDirty(dirty: boolean, id?: string, filename?: string): void;
  onEditorClose(callback: (id: string) => void): () => void;
  editorCloseResult(id: string, accepted: boolean): void;
  // Unsaved team changes hold a quit as an unsaved file does; null takes the question back.
  teamDirty?(dirty: boolean): void;
  onTeamClose?(callback: (id: string | null) => void): () => void;
  closePreview(id: string): Promise<Result<void>>;
  openLink(id: string, target: string): Promise<Result<ProjectLocation>>;
  // The full path of the file or folder a link in the project names (an SSH project's on that computer); null for a web address.
  linkPath(id: string, target: string): Promise<Result<string | null>>;
  openVideo(id: string, relativePath: string): Promise<Result<void>>;
  revealProject(id: string): Promise<Result<ProjectLocation>>;
  // An SSH project's file, copied to a place the owner picks in a save dialog; cancelled when the dialog was closed.
  downloadRemoteFile(id: string, relativePath: string): Promise<Result<RemoteDownload>>;
  // The local path of a dropped or pasted file ('' when it has none).
  getFilePath(file: File): string;
  pickUploadLocal(id: string, kind: 'files' | 'folders'): Promise<Result<UploadPickResult>>;
  uploadRemoteEntries(id: string, directory: string, localPaths: string[], options?: { conflict?: TransferConflictMode }): Promise<Result<RemoteUploadResult>>;
  downloadRemoteEntries(id: string, relativePaths: string[], options?: { token?: string; conflict?: TransferConflictMode }): Promise<Result<RemoteBatchDownloadResult>>;
  startTerminal(id: string): Promise<Result<void>>;
  addTerminal(id: string, start?: boolean): Promise<Result<string>>;
  closeTerminal(id: string): Promise<Result<boolean>>;
  restartTerminal(id: string): Promise<Result<boolean>>;
  // Every running pane of the project, each as restartTerminal does; false when the owner cancelled.
  restartProject(id: string): Promise<Result<boolean>>;
  // Without a view it only reads the output so far and joins nothing.
  attachTerminal(id: string, view?: TerminalView): Promise<Result<TerminalSnapshot>>;
  terminalSnapshotParsed(id: string, view: TerminalView): void;
  terminalPacketParsed(id: string, view: TerminalView, seq: number): void;
  detachTerminal(id: string, view: TerminalView): void;
  // projectId: where a relative name starts and, for an SSH project, the computer the picture is read back from.
  agentImage(file: string, projectId?: string): Promise<Result<{ url: string; width: number; height: number }>>;
  // A copy of a generated picture to where the reader picks in a save dialog: the path written, null when dismissed.
  saveImageAs(file: string, projectId?: string): Promise<Result<string | null>>;
  agentDocument(projectId: string, file: string): Promise<Result<{ content: string; truncated: boolean }>>;
  // A file or folder the owner handed over, for a message; pasted: its name and bytes, for one without a path. id: any new one, for its progress and cancel.
  attachFile(terminalId: string, id: string, file: File, pasted?: { name: string; bytes: ArrayBuffer }): Promise<Result<AttachedFile>>;
  cancelAttach(id: string): Promise<Result<void>>;
  onAttachProgress(callback: (progress: { id: string; share: number }) => void): () => void;
  saveImage(terminalId: string, bytes: ArrayBuffer, type: string): Promise<Result<string>>;
  clipboardImage(terminalId: string): Promise<Result<string | null>>;
  fileCard(id: string, file: string): Promise<Result<FileCard>>;
  onRouting(callback: () => void): () => void;
  // A null terminal id reads the configured seats without a running session.
  routingSeats(projectId?: string | null, terminalId?: string | null): Promise<SeatsInfo | null>;
  // Reads the model lists again (throttled in main) and returns the seats with the fresh catalog.
  refreshRouting(projectId?: string | null, terminalId?: string | null, reason?: 'dialog' | 'manual'): Promise<SeatsInfo | null>;
  saveRouting(scope: 'template' | 'project', projectId: string | null, config: RoutingConfig, base: string | null): Promise<{ ok: true; digest?: string } | SeatsSaveError>;
  resolveRouting(projectId: string, action: RoutingAction, digest: string): Promise<{ ok: true } | SeatsSaveError>;
  // The owner's answer to a change the lead made to the team (TeamChangeBlock).
  answerTeamChange(projectId: string, terminalId: string, changeId: string, answer: TeamChangeAnswer): Promise<{ ok: true } | { ok: false; error: string }>;
  callFile(terminalId: string, callId: string, kind: 'brief' | 'log'): Promise<CallFileResult>;
  interveneAgent(terminalId: string, callId: string, text: string): Promise<Result<AgentIntervention>>;
  stopAgent(terminalId: string, callId: string): Promise<Result<AgentIntervention>>;
  // Reserved for main: the owner chose 再等等 on a stuck run, so main starts judging it again from now. Absent until main provides it.
  waitStuckRole?(projectId: string, runId: string): Promise<Result<void>>;
  // A view sends its sessionId with keys and paste. Only automatic replies carry a packet in reply.
  // With a pasteId: the text of that paste, which main takes once, or an empty one to give it up, which fails it.
  writeTerminal(id: string, data: string, reply?: TerminalReply, sessionId?: string, pasteId?: PasteId): void;
  // A text to paste is about to be read: from here on main keeps what is typed in any view of the session behind it, for two seconds at most.
  // Answers when that ends. true: the shell has taken the text. false: it has not and never will, whatever the cause.
  holdTerminal(id: string, view: TerminalView, pasteId: PasteId): Promise<boolean>;
  // Sends the output main still buffers to the views first. false: the session is another one or has ended.
  // With a pasteId: text is what that paste will write, which main has another view write if this one leaves; an empty text ends the paste
  // in silence, the clipboard held none. false also when the paste is over.
  syncTerminal(id: string, sessionId: string, pasteId?: PasteId, text?: string): Promise<boolean>;
  // Sends the buffered output, then resizes the shell, or only the history of one that has ended. false: nothing changed (another
  // session, or a size out of range). true: main took it and tells every view of it, this one included, through onTerminalSize,
  // before this answer or after it.
  resizeTerminal(id: string, cols: number, rows: number, sessionId?: string): Promise<boolean>;
  copy(text: string): Promise<Result<void>>;
  readClipboard(): Promise<Result<string>>;
  terminalFocus(id: string, focused: boolean): void;
  onState(callback: (state: Workspace) => void): () => void;
  // Whether anyone can see this window: false while it is hidden or minimized (seen.ts).
  onSeen(callback: (seen: boolean) => void): () => void;
  // The owner's answer to a question of the list, sent to who asked it; once it is taken the question leaves. settle: it needs no answer.
  ownerQuestions: {
    answer(id: string, text: string): Promise<{ ok: true; value: null } | { ok: false; error: string }>;
    settle(id: string): Promise<{ ok: true; value: null } | { ok: false; error: string }>;
  };
  // The owner is about to write in this pane: main wakes its session if its process was released, else does nothing.
  native: { warm(terminalId: string): void };
  // only: hand the callback the packets of that terminal's session alone; without it, every terminal's.
  onTerminalData(callback: (packet: TerminalPacket) => void, only?: { id: string; sessionId: string | null }): () => void;
  // Every size main takes for a terminal, the one it has already too, for all views of its session, the one that asked included; and
  // the size as it is, marked again, for the views that stay when another leaves. only: as onTerminalData.
  onTerminalSize(callback: (packet: TerminalResize) => void, only?: { id: string; sessionId: string | null }): () => void;
  onFocusProject(callback: (id: string) => void): () => void;
  onError(callback: (message: string) => void): () => void;
  acknowledgeRolePermissionsNotice(terminalId: string): void;
  minimize(): void; maximize(): void; toggleFullScreen(): void; isFullScreen(): Promise<Result<boolean>>; onFullScreen(callback: (fullScreen: boolean) => void): () => void; close(): void;
  // Escape pressed while the focus is inside a web page's frame, where the window gets no keys.
  onFrameEscape(callback: () => void): () => void;
  quit(): Promise<Result<boolean>>;
  onMenuCommand(callback: (command: MenuCommand) => void): () => void;
  runView(projectId: string, runId: string): Promise<RunView | RemoteRunView | null>;
  onRunSteps(callback: (change: RunStepsChange) => void): () => void;
  // restore: brings back an entry that was dropped; an app started before it was added has none.
  teamMemory: TeamMemoryApi & { restore?(projectId: string, input: { entryId: string }): Promise<MemoryReceipt> };
};
declare global { interface Window { agentrix: Bridge; } }

// The member window's run (electron/features/memory/query.cjs runView); the step rules live in run-steps.mjs.
export type { Act, Count, CountKey, Phase, PhaseMark, RunProgress, RunResult, RunStep, Stretch } from '../../electron/features/run-steps/run-steps.mjs';
export type RunView = {
  runId: string; seat: string | null; title: string; agent: string; model: string | null;
  state: 'starting' | 'running' | 'waiting' | 'done' | 'failed' | 'stopped';
  failure: { reason: string; detail: string | null; exitCode?: number } | null;
  startedAt: number | null; endedAt: number | null;
  steps: RunStep[]; progress: RunProgress;
  report: string | null;               // the role's final report
  result: RunResult | null;            // a finished run's own diff and checks; null while it runs
  missing: null | 'not-kept' | 'not-started'; // why steps is empty: before steps were kept, or not started yet
  revision: number;                    // grows with each stored change to the steps
  omitted: number;                     // earliest steps dropped past the 300-step limit
};
// An SSH project's role runs on the other computer; its steps are not kept on this one.
export type RemoteRunView = { runId: string; missing: 'remote' };
export type RunStepsChange = { runId: string; revision: number; current: Phase | null };
