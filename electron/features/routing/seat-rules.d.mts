import type { AgentProvider } from '../../../src/shared/agent-events';
import type { FastMode, SeatModel } from '../../../src/shared/types';

export { adapterOfModel, agentOfModel } from '../cli-adapters/registry.mjs';

export const EFFORT: RegExp;
export function validModel(model: unknown): model is string;
export function allowsUltracode(model: string, isLead: boolean): boolean;
export function resolveSeatFast(fast: FastMode | null | undefined, row?: Pick<SeatModel, 'fast' | 'ultrafast'> | null): FastMode;
export function rankByName(model: string): 1 | 2 | 3;
export function unsupportedEffort(family: AgentProvider): string;

export const MAX_SEAT_REPLICAS: number;
export const SEAT_REPLICA_PATTERN: RegExp;
export function parseSeatReplica(seat: unknown): { base: string; replica: number | null } | null;
export function baseSeatId(seat: unknown): string;
export function replicaOfSeat(seat: unknown): number | null;
export function formatSeatReplica(base: string, replica?: number | null): string;
export function formatReplicaName(baseName: string, replica?: number | null): string;
