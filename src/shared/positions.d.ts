declare module '*/shared/positions.mjs' {
  export type Position = 'researcher' | 'manager';
  export type PositionPanes = { researcher: string; manager: string };
  type Placed = { kind?: string; positions?: PositionPanes | null } | null | undefined;
  export const POSITIONS: readonly ['researcher', 'manager'];
  export const POSITION_NAMES: Readonly<Record<Position, string>>;
  export const SEAT_OF: Readonly<Record<Position, string>>;
  export function positionPanes(project: Placed): PositionPanes | null;
  export function positionOf(project: Placed, terminalId: string | null | undefined): Position | null;
}
