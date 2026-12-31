// Provider-neutral snapshots and live events. Unknown observations stay null.
import type { FastMode } from './types';
import type { ClaudeBilling } from './claude-billing.ts';
export type AgentProvider = 'claude' | 'codex' | 'agy';
export type NativeTransport = 'claude-sdk' | 'codex-app-server' | 'agy-acp';
export type SessionState = 'starting' | 'idle' | 'running' | 'waiting' | 'stopping' | 'stopped' | 'disconnected' | 'failed';
export type SwitchPath = 'api' | 'native';
// The owner's mode switch held on a session with work in the background, until the owner chooses to stop that work or it ends
// (electron/features/native-session/mode-change.cjs). `reason`: why the question is asked again.
export type ModeChange = {
  changeId: number; requestId: string | null; phase: 'stable' | 'awaiting-choice' | 'waiting-background';
  background: { count: number | null; known: boolean }; reason: 'stop_unconfirmed' | null;
};
// What the agent may do without asking, as Settings names it; 'config' leaves it to the CLI's own configuration, so nobody can say.
export type AgentAccess = 'full' | 'risky' | 'config' | 'ask';
// The CLI and access the owner was shown for a message sent during a move: main gives it to that CLI with that access, else gives it back.
export type ShownTarget = { agent: AgentProvider; permissions: Exclude<AgentAccess, 'config'> };
export type SwitchState = {
  changeId: number; revision?: number; current: SwitchPath; target: SwitchPath;
  phase: 'stable' | 'waiting-turn' | 'awaiting-choice' | 'waiting-background' | 'preparing' | 'switching' | 'rolling-back';
  background: { count: number | null; known: boolean }; requestId: string | null; reason: string | null;
  outcome?: 'switched' | 'failed' | 'restored' | 'stopped';
  // What stopped a failed change whose reason is only main's general sentence: the failure's code, or its message when it had none.
  cause?: string;
  fromAgent?: AgentProvider;
  toAgent?: AgentProvider;
  toModel?: string | null;
  toEffort?: string | null;
  toFast?: FastMode | null;
  // The access the new CLI's conversation gets, as main reads it when a move to another CLI begins; null where it does not know.
  toPermissions?: AgentAccess | null;
  previousSession?: { agent: AgentProvider; providerSessionId: string | null } | null;
};
export type NativePendingInput = { clientMessageId: string; text: string; images?: string[] };
export type NativeDraft = { version: number; text: string; images: string[]; undelivered: NativePendingInput[] };
export type NativeHandoff = { changeId: number; draft: NativeDraft };
export type NativeHandoffReceipt = { changeId: number; version: number; accepted: boolean };
export type AgentItemKind = 'user-message' | 'agent-message' | 'reasoning-summary' | 'command' | 'file-change' | 'tool' | 'plan' | 'web' | 'other'
  // A letter between a project's two positions: content.letter (types.ts, Letter).
  | 'letter';
export type AgentItemStatus = 'in-progress' | 'running' | 'pending' | 'completed' | 'failed' | 'interrupted' | 'unknown';
export type RoutingValues = { model: string | null; effort: string | null; fast: FastMode | null };
export type TokenCounts = { input: number | null; cachedInput: number | null; cacheWrite: number | null; output: number | null; reasoning: number | null };
export type UsagePayload = TokenCounts & { contextWindow: number | null; costUsdMicros: number | null; costEstimated: boolean | null; contextTokens?: number | null; round?: TokenCounts | null };
export type TurnCompletion = { status: 'completed' | 'failed' | 'interrupted' | 'unknown'; error: string | null;
  terminalReason?: string | null; message?: string | null; durationMs?: number | null; apiDurationMs?: number | null;
  costUsdMicros?: number | null; costEstimated?: boolean | null; tokens?: TokenCounts | null };
export type QuotaCredits = { hasCredits: boolean; unlimited: boolean; balance: string | null };
export type LimitsPayload = {
  scopeId: string; billingRoute: 'api' | 'subscription' | 'unknown'; observedAtMs: number | null;
  state: 'ready' | 'stale' | 'loading' | 'unavailable' | 'error';
  limitsById: Record<string, { primary?: { usedPercent: number | null; windowDurationMins: number | null; resetsAtMs: number | null } | null; secondary?: { usedPercent: number | null; windowDurationMins: number | null; resetsAtMs: number | null } | null }>;
  resetCredits: { availableCount: number | null } | null;
  ordinaryUsageAllowed: boolean | null; source: string;
  credits?: QuotaCredits | null;
  spendControlReached?: boolean | null;
  rateLimitReachedType?: string | null;
  usingCredits?: boolean;
  providerStatus?: 'allowed' | 'allowed_warning' | 'rejected';
  notice?: { code: 'credits_required' | 'rate_limited' | 'spend_limit'; message: string; resetsAtMs: number | null; action?: 'check-console'; url?: string } | null;
};
export type RequestQuestion = { id: string; question: string; header?: string; options?: { label: string; description?: string }[]; multiSelect?: boolean; isSecret?: boolean; allowFreeText?: boolean };
export type RequestPayload = {
  requestId: string; kind: 'command' | 'file-change' | 'permissions' | 'tool' | 'question' | 'elicitation' | 'plan';
  blocking: boolean; title: string; preview: string | null; actions: string[];
  // facts: what Agentrix itself states about the request, one line each, in the owner's language; absent when there is nothing to state.
  // preview holds only what the agent wrote, so the two are never shown as one text.
  facts?: string[];
  questions?: RequestQuestion[]; providerData: Record<string, unknown> | null;
};
export type AgentEventPayloads = {
  'switch.updated': SwitchState;
  'mode.updated': ModeChange;
  'session.state': { state: SessionState; reason: string | null };
  'turn.started': { origin: 'user' | 'automatic' | 'resume'; clientMessageId: string | null };
  'turn.completed': TurnCompletion;
  'item.upsert': { kind: AgentItemKind; status: AgentItemStatus; content: Record<string, unknown> };
  'item.delta': { channel: 'text' | 'output' | 'reasoning-summary' | 'plan'; text: string; index?: number };
  'turn.diff': { diff: string };
  'plan.updated': { explanation: string | null; steps: { step: string; status: 'pending' | 'in-progress' | 'completed' }[] };
  'request.opened': RequestPayload;
  'request.resolved': { requestId: string; resolution: 'allowed' | 'denied' | 'answered' | 'cancelled' | 'expired'; reason: string | null };
  // reason: why a rejected message came back, main's sentence for the owner or a code the page has words for.
  'input.receipt': { clientMessageId: string; status: 'queued' | 'delivered' | 'consumed' | 'rejected' | 'unknown'; reason?: string };
  'usage.updated': UsagePayload;
  'context.compacting': { active: boolean };
  'context.compacted': { trigger: 'auto' | 'manual'; preTokens: number | null; postTokens: number | null };
  'item.dropped': { reason: 'too_large'; bytes: number };
  // Told once when a session starts: the host's global Codex rules file (path), which applies to every project; or that a
  // Claude session runs on Claude Code's own sign-in although an API key is saved, and why the key is not used.
  'session.notice': { code: 'host_rules'; path: string } | { code: 'conversation_missing' } | { code: 'sign_in_route'; reason: 'invalid_key' | 'key_forbidden' | 'credits_exhausted' | 'account_limit' };
  'limits.updated': LimitsPayload;
  'routing.updated': {
    declared: RoutingValues;
    effective: RoutingValues;
    observed: RoutingValues;
    reason: string | null;
  };
  'path.changed': { previous: 'api' | 'subscription' | null; selected: 'api' | 'subscription'; reason: string | null };
  'error': { code: string; message: string; retryable: boolean; willRetry: boolean; stage: string };
};
export type AgentEventType = keyof AgentEventPayloads;
export type AgentEvent = { [K in AgentEventType]: {
  schemaVersion: 1; eventId: string; sequence: number; connectionEpoch: string;
  provider: AgentProvider; transport: NativeTransport;
  projectId: string; terminalId: string; runtimeSessionId: string; providerSessionId: string | null;
  runId: string | null; turnId: string | null; itemId: string | null;
  receivedAtMs: number; occurredAtMs: number | null; replay: boolean; type: K; payload: AgentEventPayloads[K];
} }[AgentEventType];
// claudeBilling: Settings → Claude 计费方式; absent when never chosen (a saved API key is then used).
export type NativeSettings = { codexAutoReset: boolean; claudeBilling?: ClaudeBilling };
export type NativeAnswer = { decision: 'allow' | 'deny' } | { answers: Record<string, string | string[]> }
  | { switch: { changeId: number; requestId: string; action: 'wait' | 'now' | 'retry' } } | { mode: { changeId: number; requestId: string; action: 'wait' | 'now' } }
  | { handoff: NativeHandoff };
// A snapshot may hold only the session's tail: hasEarlier says older events are archived, and historyCursor asks for the page before the tail.
export type NativeSnapshot = { runtimeSessionId: string; lastSequence: number; events: AgentEvent[]; state: SessionState; switchState?: SwitchState; handoff?: NativeHandoff;
  hasEarlier?: boolean; historyCursor?: string | null };
// One page of a session's events from before what the window already holds, oldest first; its own cursor asks for the page before it.
export type NativeHistoryPageRequest = { cursor: string; limit?: number };
export type NativeHistoryPage = { runtimeSessionId: string; events: AgentEvent[]; historyCursor: string | null; hasEarlier: boolean };
export type AgentPathState = { path: 'api' | 'native' | null; reason: string | null; limits: LimitsPayload | null };
export type NativeUsage = { month: string; todayUsdMicros: number | null; monthUsdMicros: number | null; estimated: true; agents: Record<AgentProvider, AgentPathState>; switches: { waiting: number } };
