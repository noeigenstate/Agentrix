import type { AgentProvider } from '../../../src/shared/agent-events';
import type { FastMode, SeatModel } from '../../../src/shared/types';
import type { adapterOfModel } from '../cli-adapters/registry.mjs';

export { adapterOfModel, agentOfModel } from '../cli-adapters/registry.mjs';

export const EFFORT: RegExp;
export function validModel(model: unknown): model is string;
export function namesNoModel(model: string): boolean;
export function orchestrationMode(model: string): boolean;
export function allowsUltracode(model: string, isLead: boolean): boolean;
export function resolveSeatFast(fast: FastMode | null | undefined, row?: Pick<SeatModel, 'fast' | 'ultrafast'> | null): FastMode;
export function modelSeatFast(fast: FastMode | undefined, manifest: ReturnType<typeof adapterOfModel>['manifest'], row?: SeatModel | null): FastMode;
export function effortValue(value: unknown): string | null;
export function effortRuledOut(effort: string, row?: (Pick<SeatModel, 'efforts' | 'listed'> & { effortsReason?: 'unknown' }) | null): boolean;
export function speedUnknown(row?: Pick<SeatModel, 'listed' | 'fastReason'> | null): boolean;
type ReleaseRow = { model: string; listed?: boolean; alias?: string };
export function aliasTargets(models: readonly ReleaseRow[]): Map<string, { model: string; version: string[]; explicit: boolean }>;
export function releaseOf(model: string): RegExpExecArray | null;
export function rankByName(model: string): 1 | 2 | 3;
export function unsupportedEffort(family: AgentProvider): string;

export const MAX_SEAT_REPLICAS: number;
export const SEAT_REPLICA_PATTERN: RegExp;
export function parseSeatReplica(seat: unknown): { base: string; replica: number | null } | null;
export function baseSeatId(seat: unknown): string;
export function replicaOfSeat(seat: unknown): number | null;
export function formatSeatReplica(base: string, replica?: number | null): string;
export function formatReplicaName(baseName: string, replica?: number | null): string;
