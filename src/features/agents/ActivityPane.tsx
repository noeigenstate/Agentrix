import type { AgentsState, ProjectTerminal, SeatId } from '../../shared/types';
import { t } from '../../shared/i18n';
import { cliNames } from '../../shared/cli-names';
import { cliStateFor, useScreenValue } from '../terminal/terminal-screen.ts';
import { RoutingKeyCard } from './RoutingKeyCard';
import { ApiUsage } from './ApiUsage';
import './activity-pane.css';

export { SeatsHost } from './SeatsHost';

export function ActivityPane({ terminal, terminals = [terminal], projectId, installations }: {
  terminal: ProjectTerminal; terminals?: readonly ProjectTerminal[]; projectId?: string; installations?: AgentsState | null;
}) {
  // The pane redraws when the lead starts or stops working, not on each screen update while it works.
  const leadWorking = useScreenValue(terminal.id, terminal.sessionId,
    screen => !!terminal.cliActive && cliStateFor(terminal.agent ?? 'codex', screen, terminal).working);
  const workingSeats = new Set<SeatId>();
  for (const { agentUsage } of terminals) for (const call of agentUsage?.calls ?? []) for (const item of call.items) {
    if (item.seat && item.endedAt == null && item.state !== 'done' && item.state !== 'reviewing') workingSeats.add(item.seat);
  }
  return <aside className="activity-pane" aria-label={t('活动')}>
    {!terminal.cliActive && !terminal.nativeRuntimeSessionId && <section className="activity-card">
      <p className="activity-empty">{t('总指挥启动后（{agents} 都可以），这里显示它的运行方式、用量和模型路由。', { agents: cliNames() })}</p>
    </section>}
    <ApiUsage terminal={terminal} terminals={terminals} projectId={projectId} installations={installations} />
    <RoutingKeyCard projectId={projectId} terminalId={terminal.id} sessionId={terminal.sessionId} workingSeats={workingSeats} leadWorking={leadWorking} />
  </aside>;
}
