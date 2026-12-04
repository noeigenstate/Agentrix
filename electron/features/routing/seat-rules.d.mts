import type { AgentProvider } from '../../../src/shared/agent-events';
import type { FastMode, SeatModel } from '../../../src/shared/types';

export { adapterOfModel, agentOfModel } from '../cli-adapters/registry.mjs';

export const EFFORT: RegExp;
export function validModel(model: unknown): model is string;
export function allowsUltracode(model: string, isLead: boolean): boolean;
export function resolveSeatFast(fast: FastMode | null | undefined, row?: Pick<SeatModel, 'fast' | 'ultrafast'> | null): FastMode;
export function rankByName(model: string): 1 | 2 | 3;
export function unsupportedEffort(family: AgentProvider): string;
