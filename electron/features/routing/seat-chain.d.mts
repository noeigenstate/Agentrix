import type { AgentProvider } from '../../../src/shared/agent-events';
import type { SeatChainCandidate, SeatEntry, SeatModel } from '../../../src/shared/types';

export const MAX_SEAT_CHAIN: 5;
export const SEAT_ENTRY_KEYS: readonly ['model', 'effort', 'fast'];
export const SEAT_CHAIN_KEYS: readonly ['model', 'effort', 'fast', 'fallbacks'];

export type SeatChainInput = SeatEntry & { fallbacks?: SeatEntry[] };
export type SeatChainOptions = { stored?: boolean; file?: boolean; allowedKeys?: readonly string[] };

export function cleanChainEntry(raw: unknown, seat?: string, models?: readonly SeatModel[] | null, options?: SeatChainOptions): SeatEntry;
export function dedupeSeatChain<T extends { model: string }>(entries: readonly T[]): T[];
export function cleanSeatChain(raw: unknown, seat?: string, models?: readonly SeatModel[] | null, options?: SeatChainOptions): SeatChainInput;
export function seatChainEntries(chain: SeatChainInput | readonly SeatEntry[]): SeatEntry[];
export function resolveSeatChain(chain: SeatChainInput | readonly SeatEntry[], models?: readonly SeatModel[] | null): SeatChainCandidate[];
export function sameSeatChain(left: SeatChainInput | readonly SeatEntry[] | null | undefined, right: SeatChainInput | readonly SeatEntry[] | null | undefined): boolean;
export type { AgentProvider };
