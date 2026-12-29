import type { GitChange } from '../../shared/types';

// missing: nothing is on disk at a conflict's path, so there is nothing to open.
export type ConflictChange = GitChange & { missing?: boolean };
// How a conflict is taken out of the merge: the file staged as it is on disk, or its deletion.
export type ConflictStep = 'add' | 'remove';

// Resolves to whether it was done: main may ask first, about conflict markers left in the file.
export function resolveConflicted(projectId: string, path: string, resolve: ConflictStep) {
  const options = { path, resolve };
  return window.agentrix.gitApply(projectId, '', options);
}
