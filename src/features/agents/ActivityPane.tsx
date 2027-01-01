import { useSyncExternalStore } from 'react';
import type { AgentsState, Project, ProjectTerminal } from '../../shared/types';
import { t } from '../../shared/i18n';
import { TeamColumn } from './TeamColumn';
import { followColumn, teamColumn } from './team-column.ts';
import './activity-pane.css';

export { SeatsHost } from './SeatsHost';

const unplaced = () => {};

/** The right column of the expanded project. Where it lies over the conversation, Esc in it takes it away (the settings in it first). */
export function ActivityPane({ terminal, terminals = [terminal], projectId, work, installations }: {
  terminal: ProjectTerminal; terminals?: readonly ProjectTerminal[]; projectId: string; work?: Project['work']; installations?: AgentsState | null;
}) {
  const placed = useSyncExternalStore(followColumn, teamColumn, teamColumn), place = placed?.projectId === projectId ? placed : null;
  return <aside className="activity-pane" aria-label={t('活动')}
    onKeyDown={place?.over ? event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); place.close(); } } : undefined}>
    <TeamColumn key={projectId} projectId={projectId} terminal={terminal} terminals={terminals} work={work} installations={installations} onError={place?.onError ?? unplaced} />
  </aside>;
}
