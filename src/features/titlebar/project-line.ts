// A project as the title bar's list tells it: its name and the one state its card shows too (pressingPosition, else projectState).
import { projectState, type ProjectState } from '../../shared/project-state.ts';
import { POSITION_WORDS } from '../../shared/position-state.ts';
import { WAIT_WORDS } from '../../shared/wait-words.ts';
import type { Project } from '../../shared/types';
import { pressingPosition } from '../workspace/position-badge.ts';

// asks: what it waits for the owner with. word: its state in Chinese for t(), empty for a project at rest.
export type ProjectLine = { id: string; name: string; state: ProjectState['kind']; asks?: ProjectState['asks']; word: string };
const WORDS: Partial<Record<ProjectState['kind'], string>> = { stuck: '卡住了', resources: '等待系统资源', working: '正在处理',
  review: '等待你查看', error: '需要检查', complete: '本轮已完成' };

/** asking: the terminals whose session waits with a question (askingPanes). */
export function projectLine(project: Project, asking: string): ProjectLine {
  const pressing = pressingPosition(project, asking), { kind, asks } = pressing?.badge ?? projectState(project, asking);
  const word = asks ? WAIT_WORDS[asks] : pressing?.state === 'stopped' ? POSITION_WORDS.stopped : WORDS[kind] ?? '';
  return { id: project.id, name: project.name, state: kind, asks, word };
}
