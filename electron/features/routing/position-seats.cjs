// The Researcher's seat of a local project whose lead is split into two positions (shared/positions.mjs). It stands in the routing beside the
// team and is never one of its roles: only the view of the Researcher's own pane has it, as the lead.
const { SEAT_OF, POSITION_NAMES } = require('../../shared/positions.mjs');
const modelSeats = require('./model-seats.cjs');

const RESEARCH_LEAD = SEAT_OF.researcher;
const seatOf = seat => Object.fromEntries(['model', 'effort', 'fast'].filter(key => seat[key] !== undefined).map(key => [key, seat[key]]));

// The choice in the form of a resolved role. Without a model of its own the position runs on the lead's.
function researchLead(config, leadSeat) {
  const own = config.roles[RESEARCH_LEAD], choice = own?.model === undefined ? leadSeat : own;
  return { row: { id: RESEARCH_LEAD, name: POSITION_NAMES.researcher, kind: 'lead', source: 'builtin', enabled: own?.enabled === true, fresh: false, definition: { access: 'read' } },
    seat: choice && seatOf(choice) };
}

// The roles a position is told of: the Researcher only of workers that change nothing.
const positionRoles = (roles, position) => position === 'researcher' && roles
  ? roles.filter(role => role.kind !== 'lead' && role.definition?.access === 'read') : roles;

// A project's seats as the pane of a position has them. The Researcher's `effective` keeps every worker, as any of them may be started read-only.
function positionSeats(info, position) {
  if (!info || !position) return info;
  const positions = { ...SEAT_OF };
  if (position !== 'researcher') return { ...info, positions };
  const { [info.lead]: leadSeat, ...workers } = info.effective, { seat } = researchLead(info.config ?? info.template, leadSeat);
  const own = seat ? { [RESEARCH_LEAD]: seat } : {}, effective = { ...workers, ...own };
  const roles = positionRoles(info.roles, position), seats = roles.filter(role => role.enabled).map(role => role.id);
  return { ...info, positions, lead: RESEARCH_LEAD, effective, roles, seats, authors: [], fresh: info.fresh.filter(id => seats.includes(id)),
    ...modelSeats.leadConfiguration(effective, RESEARCH_LEAD, info.installed, info.catalog, false, modelSeats.absentClis(info.cliStates)),
    issues: [...info.issues.filter(issue => issue.slot !== info.lead), ...modelSeats.seatIssues(own, info.catalog, false, { ...info, lead: RESEARCH_LEAD })] };
}

module.exports = { RESEARCH_LEAD, researchLead, positionRoles, positionSeats };
