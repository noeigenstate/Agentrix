import { useEffect, useState, useSyncExternalStore, type ComponentProps } from 'react';
import type { AgentsState, ProjectTerminal, SeatId } from '../../shared/types';
import { t } from '../../shared/i18n';
import { cliNames } from '../../shared/cli-names';
import { timeRuns } from '../../shared/member-state.ts';
import { leadState } from './lead-state.ts';
import { RoutingKeyCard } from './RoutingKeyCard';
import { resolveSeatId } from './routing-seats.ts';
import { ApiUsage } from './ApiUsage';
import type { TeamColumn } from './TeamColumn';
import { followColumn, teamColumn } from './team-column.ts';
import './activity-pane.css';

export { SeatsHost } from './SeatsHost';

// The code of a project's own team column comes with the first project that has two positions; the window's code, which it shares, is loaded ahead (SeatsHost).
let loaded: typeof TeamColumn | null = null;
function TeamColumnLater(props: ComponentProps<typeof TeamColumn>) {
  const [Column, setColumn] = useState(() => loaded), { onError } = props.place;
  useEffect(() => {
    if (Column) return;
    let live = true;
    import('./TeamColumn').then(module => { loaded = module.TeamColumn; if (live) setColumn(() => loaded); }, (error: unknown) => { if (live) onError(String(error)); });
    return () => { live = false; };
  }, [Column, onError]);
  return Column ? <Column {...props} /> : null;
}

export function ActivityPane({ terminal, terminals = [terminal], projectId, installations }: {
  terminal: ProjectTerminal; terminals?: readonly ProjectTerminal[]; projectId?: string; installations?: AgentsState | null;
}) {
  const place = useSyncExternalStore(followColumn, teamColumn, teamColumn), column = place?.projectId === projectId ? place : null;
  const leadWorking = terminal.cliActive && leadState(terminal).working;
  const workingSeats = new Set<SeatId>();
  for (const { agentUsage } of terminals) for (const call of agentUsage?.calls ?? []) for (const item of call.items) {
    // A temporary replica (developer#2, developer/frontend#2) works for the base seat main recorded for it. A stuck run and one waiting for the
    // owner are not working.
    if (item.seat && timeRuns(item)) workingSeats.add(resolveSeatId(item.seat, [], item.baseSeat));
  }
  return <aside className={column ? `activity-pane has-team${column.over ? ' is-over' : ''}` : 'activity-pane'} aria-label={t('活动')}
    onKeyDown={column?.over ? event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); column.close(); } } : undefined}>
    {!terminal.cliActive && !terminal.nativeRuntimeSessionId && <section className="activity-card">
      <h3 className="activity-card-title">{t('活动')}</h3>
      <p className="activity-empty">{t('总指挥启动后（{agents} 都可以），这里显示它的运行方式、用量和模型路由。', { agents: cliNames() })}</p>
    </section>}
    <ApiUsage terminal={terminal} terminals={terminals} projectId={projectId} installations={installations} />
    {column ? <TeamColumnLater key={column.projectId} place={column} terminals={terminals} />
      : <RoutingKeyCard projectId={projectId} terminalId={terminal.id} sessionId={terminal.sessionId} workingSeats={workingSeats} leadWorking={leadWorking} />}
  </aside>;
}
