// The renderer's one view of the main process's native sessions: window.agentrix.nativeSession (contract-addendum 4). The bridge itself
// and its preload wiring belong to the main side; this file is the consumer-side shape of it, so the rest of the module never reaches
// into window. Every call returns a Result; a build or a test without the bridge reads as "no native sessions" (null).
import type { AgentCommand, ConnectionTest, NativeHistorySession, NativeRunOptions, NativeRunOptionsPatch, Result } from '../../shared/types';
import type { AgentEvent, AgentProvider, LimitsPayload as SharedLimits, NativeAnswer, NativeSettings, NativeSnapshot, ShownTarget } from '../../shared/agent-events';
export type { NativeAnswer, NativeHistoryPage, NativeHistoryPageRequest, NativeSnapshot, NativeDraft, NativeHandoff, NativeHandoffReceipt, NativePendingInput, ShownTarget, SwitchState,
  ModeChange } from '../../shared/agent-events';

export type NativeAgent = AgentProvider;
type SessionApi = Window['agentrix']['nativeSession'];
export type { NativeSettings };

// One limit the provider reported, of any length (null when it gave none); a value the provider did not give is null, never 0.
export type LimitWindow = { usedPercent: number | null; windowDurationMins: number | null; resetsAtMs: number | null };
export type LimitsPayload = {
  state?: string | null; reason?: string | null; observedAtMs?: number | null; ordinaryUsageAllowed?: boolean | null;
  limitsById?: Record<string, { limitName?: string | null; primary?: LimitWindow | null; secondary?: LimitWindow | null } | null> | null;
  resetCredits?: { availableCount?: number | null } | null;
  // What the provider itself says about the allowance: whether it rejects, and the notice that a limit was reached (with when it recovers, when it says).
  providerStatus?: SharedLimits['providerStatus'] | null; notice?: SharedLimits['notice'];
  // Paid credits go on covering the work after the included allowance is used up.
  usingCredits?: boolean;
};
// What an agent is connected through right now (contract addendum 2): the API key, the subscription login, nothing running, or not known.
export type ConnectionKind = 'api' | 'subscription' | 'none' | 'unknown';
export type AgentConnection = { kind: ConnectionKind; source: string | null; observedAt: number | null; active?: boolean };
export type NextPath = { path: 'api' | 'native' | null; reason: string | null };
export type AgentPathState = { path: 'api' | 'native' | null; reason: string | null; next: NextPath; limits: LimitsPayload | null; connection?: AgentConnection | null };

// The answer to the owner's click on 测试连接 (contract addendum 2); it never carries the key.
export type KeyCheck = ConnectionTest['key']['status'];
export type { ConnectionTest };
export type NativeUsage = {
  month: string; apiRecords: boolean; todayUsdMicros: number | null; monthUsdMicros: number | null; estimated: true;
  agents: Record<NativeAgent, AgentPathState>;
  // Owner sessions still on their way to a changed run mode, counted by main; absent from an older main.
  switches?: { waiting: number } | null;
};

// Main's refusal of a new conversation while members of this one work: nothing was done, and the owner may ask again with stopMembers.
export type MembersWorking = { ok: false; code: 'members-working'; count: number; error: string };

// One page of the project's earlier conversations, newest first. Its cursor asks for the next page of the same session; null is the end.
export type EarlierPage = { sessions: NativeHistorySession[]; nextCursor: string | null };

export interface NativeBridge {
  // What main hears of a card's message box (composer-state.ts); an older main keeps no process for it.
  composer?: SessionApi['composer'];
  // The words typed and not sent, across a restart of the app (draft-keep.ts).
  typedDrafts?: SessionApi['typedDrafts'];
  keepTyped?: SessionApi['keepTyped'];
  onDraftsClosed?: SessionApi['onDraftsClosed'];
  start(terminalId: string, options: { agent: NativeAgent; resume?: boolean }): Promise<Result<{ runtimeSessionId: string }>>;
  resume?: SessionApi['resume'];
  history?(terminalId: string, agent: NativeAgent, options: { runtimeSessionId: string; cursor?: string }): Promise<Result<EarlierPage>>;
  // Goes back to one of them; the session that runs stays until that one is ready. An older main has none, and the page then offers no list.
  openHistory?(terminalId: string, runtimeSessionId: string, id: string): Promise<Result<{ runtimeSessionId: string }>>;
  remoteModels?: SessionApi['remoteModels'];
  // shown: the CLI and access the box showed, for a message sent while the session moves to another CLI.
  send(terminalId: string, runtimeSessionId: string, clientMessageId: string, text: string, images?: string[], shown?: ShownTarget): Promise<Result<unknown>>;
  // keepQueue: stop only the reply in hand and let the queued messages go on; without it the queue is cleared too.
  // takeBack: stop nothing and give back the one message with this id that still waits for a switch; the answer is { takenBack }.
  interrupt(terminalId: string, runtimeSessionId: string, options?: { keepQueue?: boolean } | { takeBack: string }): Promise<Result<unknown>>;
  // The commands the session runs without a terminal (contract addendum, native composer); an older main has none, and that reads as an empty list.
  commands?(terminalId: string, runtimeSessionId: string): Promise<Result<AgentCommand[]>>;
  // Native provider controls: an empty patch reads choices without starting a turn.
  // A new conversation replaces the binding; shell execution stays with the provider.
  runOptions?(terminalId: string, runtimeSessionId: string, patch: Pick<NativeRunOptionsPatch, 'permissions'>): Promise<Result<NativeRunOptions>>;
  newConversation?(terminalId: string, runtimeSessionId: string, options?: { stopMembers: true }): Promise<Result<{ runtimeSessionId: string }> | MembersWorking>;
  shell?(terminalId: string, runtimeSessionId: string, clientMessageId: string, command: string): Promise<Result<{ exitCode: number | null }>>;
  stop(terminalId: string, runtimeSessionId: string): Promise<Result<unknown>>;
  answer(terminalId: string, runtimeSessionId: string, requestId: string, answer: NativeAnswer): Promise<Result<unknown>>;
  snapshot(terminalId: string): Promise<Result<NativeSnapshot | null>>;
  // Earlier events of a session whose snapshot held only its tail (an older main has none: the window shows what it holds).
  historyPage?: SessionApi['historyPage'];
  onEvent(listener: (event: AgentEvent) => void): () => void;
  // A project's allowance numbers changed in main (a dispatched worker reported its account); an older main never says it.
  onUsageChanged?(listener: (change: { projectId: string }) => void): () => void;
  getSettings(): Promise<Result<NativeSettings>>;
  setSettings(patch: Partial<NativeSettings>): Promise<Result<unknown>>;
  keySave(key: string): Promise<Result<unknown>>;
  keyClear(): Promise<Result<unknown>>;
  keyStatus(): Promise<Result<{ saved: boolean }>>;
  // Both read the project's scope (a project-local token never decides another project's path).
  usage(projectId?: string): Promise<Result<NativeUsage>>;
  // Runs only when the owner clicks the button; never on a timer.
  testConnection(projectId?: string): Promise<Result<ConnectionTest>>;
}

// The one place that reads the bridge off window (Bridge's own type is the main side's).
export const nativeBridge = (): NativeBridge | null => (typeof window === 'undefined' ? null : (window.agentrix as unknown as { nativeSession?: NativeBridge } | undefined)?.nativeSession ?? null);

// The card's ··· menu asks the view of a terminal's session to open its list of earlier conversations (useComposerActions.ts).
export const EARLIER_ASKED = 'agentrix:earlier-conversations';
export const askEarlier = (terminalId: string) => window.dispatchEvent(new CustomEvent(EARLIER_ASKED, { detail: { terminalId } }));

// Wakes a session whose process main released, as the owner turns to its card; any other is left as it is.
export const warmSession = (terminalId: string) => (typeof window === 'undefined' ? undefined : window.agentrix?.native?.warm(terminalId));

// Opens a page through the project, the way every link is opened (the caller only passes an address it trusts).
export const openProjectLink = (projectId: string, url: string) => window.agentrix.openLink(projectId, url);

// Copying recovered input never submits it to either runtime.
export const copyNativeText = (text: string) => window.agentrix.copy(text);
