// A project as the title bar's list tells it: its name and the one state its card shows too (projectState).
import { projectState, type ProjectState } from '../../shared/project-state.ts';
import { WAIT_WORDS } from '../../shared/wait-words.ts';
import type { Project } from '../../shared/types';

// asks: what it waits for the owner with. word: its state in Chinese for t(), empty for a project at rest.
export type ProjectLine = { id: string; name: string; state: ProjectState['kind']; asks?: ProjectState['asks']; word: string };
const WORDS: Partial<Record<ProjectState['kind'], string>> = { stuck: '卡住了', resources: '等待系统资源', working: '正在处理',
  review: '等待你查看', error: '需要检查', complete: '本轮已完成' };

/** asking: the terminals whose session waits with a question (askingPanes). */
export function projectLine(project: Project, asking: string): ProjectLine {
  const { kind, asks } = projectState(project, asking);
  return { id: project.id, name: project.name, state: kind, asks, word: asks ? WAIT_WORDS[asks] : WORDS[kind] ?? '' };
}
