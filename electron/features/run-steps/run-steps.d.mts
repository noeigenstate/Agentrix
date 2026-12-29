import type { AgentEvent, AgentItemKind, AgentItemStatus } from '../../../src/shared/agent-events';
import type { MemoryNote } from '../../../src/shared/memory-steps';

export function memoryCallOf(name: string, server?: string | null): MemoryNote['call'] | null;
export function memoryNoteOf(name: string, server: string | null | undefined, input: Record<string, unknown>, output?: unknown): MemoryNote | null;

export type Phase = 'learn' | 'research' | 'edit' | 'command' | 'check' | 'look' | 'ask' | 'report';
/** The vocabulary and its stable tie order; a run shows only the phases it went through. */
export const PHASES: readonly Phase[];

export type Act = 'read' | 'search' | 'list' | 'web' | 'edit' | 'run' | 'check' | 'look' | 'ask' | 'say' | 'report' | 'tool';
export type RunStep = {
  id: string;            // the first merged item's itemId
  at: number; endedAt: number | null;
  act: Act;
  phase: Phase | null;   // null for say: a message belongs to the stretch it falls in
  status: 'running' | 'ok' | 'failed' | 'interrupted' | 'done';  // ok only for run and check; interrupted: cut off before it ended
  count: number;         // merged acts
  area: string | null;   // module (options.areaOf) or parent folder; a web step's site
  phrase: string | null; // run and check: a command-phrase.cjs phrase; tool: the tool name
  check: { key: string; passed: number | null; failed: number | null; atEnd?: true } | null; // atEnd: interrupted by the end of its run, so without a result
  items: string[];       // file names or sites, at most 20
  said: string | null;   // say and report: the role's words, redacted, one line, at most textLimit
  detail: string | null; // run and check: the command; web: the query or address; search: the pattern; redacted, at most textLimit
  memory?: { call: 'remember'; key: string; summary: string; updated: boolean } | { call: 'recall'; key: string };
  commandAt?: number;    // earliest running command start time when a command is displayed under a non-run/check act
};

export type StepEvent =
  // at: when the item happened; received (live only): when this update arrived, which orders the updates of one item.
  | { type: 'item.upsert'; itemId: string; at: number; received?: number; kind: AgentItemKind; status: AgentItemStatus; content: Record<string, unknown> }
  | { type: 'run.end'; at: number };

/** Fold state: steps for readers; the rest is bookkeeping, plain JSON. */
export type StepFold = { steps: RunStep[]; omitted: number; items: unknown[]; starts: number[]; floor: number | null; ended: number | null };
export type FoldOptions = {
  redact: (text: string) => string;          // required: stepRedactor from redact.cjs in main and the helper
  areaOf?: (path: string) => string | null;  // default: the parent folder's name
  limit?: number;                            // steps kept, default 300
  textLimit?: number;                        // said and detail length, default 240
};

/** A step still running when its run ended, as interrupted at that end; any other step as it is. */
export function cutAtEnd(step: RunStep, ended: number): RunStep;
/** The one state of several merged steps: running, failed, interrupted, else done. */
export function mergedStatus(steps: readonly Pick<RunStep, 'status'>[]): RunStep['status'];
export function emptyFold(): StepFold;
export function evictIndex(steps: readonly RunStep[], allowRunning?: boolean): number;
export function foldEvent(fold: StepFold, event: StepEvent, options: FoldOptions): StepFold;
export function foldSteps(events: StepEvent[], options: FoldOptions, fold?: StepFold): StepFold;
export function stepEvent(event: AgentEvent): StepEvent | null;
export function stepsFromEntries(entries: { id: string; at: number; role: string; text?: string; tool?: Record<string, unknown> }[], options: FoldOptions): RunStep[];
export function testCounts(output: unknown): { passed: number | null; failed: number | null };

export type PhaseMark = { phase: Phase; state: 'passed' | 'now' | 'stopped' | 'end'; steps: number; visits: number };
export type Stretch = { phase: Phase; visit: number; from: number; to: number };
export type CountKey = 'edited' | 'checks' | 'looked' | 'researched' | 'read' | 'commands';
export type Count = { key: CountKey; value: number; failed: number };
export type RunProgress = { phases: PhaseMark[]; current: Phase | null; stretches: Stretch[]; counts: Count[]; latest: string | null };
export type RunResult = { edited: number; checks: { passed: number; failed: number } };
export function progressOf(steps: RunStep[], run: { live: boolean; failed: boolean; result?: RunResult | null }): RunProgress;
