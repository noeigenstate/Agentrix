import { useEffect, useRef } from 'react';

// A request to show a file or folder in an open project's file tree, by its path from the project's folder. Only the
// tree of the project open in the workbench listens: revealInTree says whether one took the request. A folder a link
// names is opened as well (open), as the link did before the tree lit its row; a file only has its folders opened.
const trees = new Map<string, (path: string, open: boolean) => void>();

export const treeShown = (projectId: string) => trees.has(projectId);
export function revealInTree(projectId: string, path: string, open = false) {
  const reveal = trees.get(projectId);
  reveal?.(path, open);
  return !!reveal;
}

export function useTreeReveal(projectId: string, reveal: (path: string, open: boolean) => void) {
  const latest = useRef(reveal);
  latest.current = reveal;
  useEffect(() => {
    const listener = (path: string, open: boolean) => latest.current(path, open);
    trees.set(projectId, listener);
    return () => { if (trees.get(projectId) === listener) trees.delete(projectId); };
  }, [projectId]);
}
