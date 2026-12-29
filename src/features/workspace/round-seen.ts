// When the owner has seen a finished round: its conversation is on screen in the window they work in. It only ever clears an unread mark; main alone sets one.
import type { Project } from '../../shared/types';
import { projectState } from '../../shared/project-state.ts';
import { isSeen } from '../../shared/seen.ts';

/** Whether the owner works in this window: it has the focus and is neither minimized nor hidden. */
export const isInFront = () => isSeen() && !!document.hasFocus?.();

/** Tells of each change that can bring the window to the front or take it away. Returns what ends it. */
export function followFront(changed: () => void) {
  // markSeen's word comes as a visibilitychange too.
  document.addEventListener('visibilitychange', changed);
  for (const event of ['focus', 'blur']) window.addEventListener(event, changed);
  return () => {
    document.removeEventListener('visibilitychange', changed);
    for (const event of ['focus', 'blur']) window.removeEventListener(event, changed);
  };
}

/** Whether a project whose conversation is on screen has a round to mark as seen. One with a question or a permission request keeps its mark until the answer. */
export const roundToSee = (project: Project) => project.unread > 0 && !['decide', 'awaiting'].includes(projectState(project).kind);
