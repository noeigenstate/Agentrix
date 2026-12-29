// A rename or delete the tree has asked for. Text the owner gives up for it ("Don't save") is put back when it is not done.
// local: the files are on this computer, where Windows takes capitals and small letters as the same name.
type Target = { projectId: string; paths: string[]; local: boolean };
type FileChange = Target & { ended: boolean; failed: boolean; settled: (failed: boolean) => void };
const pending = new Set<FileChange>();

// Both as in electron/features/files/editor-guard.cjs, which decides whether the editor is asked at all.
function editorPath(value: string, anyCase: boolean) {
  const slash = value.replaceAll('\\', '/');
  const path = (slash.startsWith('/') ? '/' : '') + slash.split('/').filter(part => part && part !== '.').join('/');
  return anyCase ? path.toLowerCase() : path;
}
const touches = ({ paths, local }: Target, filePath: string, windows: boolean) => {
  const file = editorPath(filePath, local && windows);
  return paths.map(path => editorPath(path, local && windows)).some(path => path && `${file}/`.startsWith(path === '/' ? path : `${path}/`));
};

// The change still under way that takes this file, or a folder it is in, from its name.
export const fileChange = (projectId: string, filePath: string, windows: boolean) =>
  [...pending].find(change => change.projectId === projectId && touches(change, filePath, windows));

export async function changeFile<T>(target: Target, run: () => Promise<T>, done: (result: T) => boolean = () => true) {
  const change: FileChange = { ...target, ended: false, failed: false, settled() {} };
  pending.add(change);
  try {
    const result = await run();
    change.failed = !done(result);
    return result;
  } catch (error) { change.failed = true; throw error; }
  finally {
    pending.delete(change);
    change.ended = true;
    change.settled(change.failed);
  }
}
