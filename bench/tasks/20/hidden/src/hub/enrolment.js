// The notebooks the hub talks to. Enrolling one is done at the office, once, before it goes out.
import { readCell, writeCell } from '../disk/cell.js';
import { TidewellError } from '../errors.js';
import { requireNotebookId, requireText } from '../util/guard.js';
import { byText } from '../util/text.js';

const FILE = 'notebooks.json';

export function openEnrolment(disk, { now }) {
  const notebooks = new Map((readCell(disk, FILE) ?? []).map(notebook => [notebook.id, notebook]));
  const list = () => [...notebooks.values()].sort((a, b) => byText(a.id, b.id));

  return {
    // Enrolling again only changes the owner's name.
    enrol(id, owner = '') {
      requireNotebookId(id);
      requireText(owner, 'owner', { max: 60 });
      const notebook = { id, owner, since: notebooks.get(id)?.since ?? now() };
      writeCell(disk, FILE, [...list().filter(other => other.id !== id), notebook]);
      notebooks.set(id, notebook);
      return { ...notebook };
    },
    require(id) {
      if (!notebooks.has(id)) throw new TidewellError('NOT_ENROLLED', `notebook ${id} is not enrolled`);
      return notebooks.get(id);
    },
    list: () => list().map(notebook => ({ ...notebook })),
  };
}
