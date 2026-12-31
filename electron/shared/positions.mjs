// The two positions a local project's lead can be split into. A project without them has one lead.
/** @typedef {'researcher' | 'manager'} Position */
/** @typedef {{ researcher: string, manager: string }} PositionPanes the terminal id of each position */
export const POSITIONS = Object.freeze(/** @type {const} */ (['researcher', 'manager']));
export const POSITION_NAMES = Object.freeze({ researcher: '研究员', manager: '工程经理' });
// The seat each position runs on. `researcher` is the id of a worker of earlier versions, so the position has its own.
export const SEAT_OF = Object.freeze({ researcher: 'research-lead', manager: 'orchestrator' });

/** @param {{ kind?: string, positions?: PositionPanes | null } | null | undefined} project @returns {PositionPanes | null} */
export const positionPanes = project => project && project.kind !== 'ssh' && project.positions || null;

/** @param {Parameters<typeof positionPanes>[0]} project @param {string | null | undefined} terminalId @returns {Position | null} */
export function positionOf(project, terminalId) {
  const panes = positionPanes(project);
  return panes ? POSITIONS.find(position => panes[position] === terminalId) ?? null : null;
}
