// What a folder is: a notebook with its id and the address of its hub, or a hub.
import { createFileDisk } from '../disk/file-disk.js';
import { readCell, writeCell } from '../disk/cell.js';
import { TidewellError } from '../errors.js';
import { openHub } from '../hub/hub.js';
import { openNotebook } from '../notebook/notebook.js';
import { createHttpLink } from '../sync/http-link.js';
import { requireNotebookId } from '../util/guard.js';

const FILE = 'config.json';

export function initFolder(dir, config) {
  const disk = createFileDisk(dir);
  if (readCell(disk, FILE)) throw new TidewellError('USAGE', `${dir} is set up already`);
  if (config.role === 'notebook') {
    requireNotebookId(config.id);
    createHttpLink(config.hub);
  }
  writeCell(disk, FILE, config);
}

function readConfig(dir, role) {
  const disk = createFileDisk(dir), config = readCell(disk, FILE);
  if (!config) throw new TidewellError('USAGE', `${dir} is not set up; begin with "init"`);
  if (role && config.role !== role) throw new TidewellError('USAGE', `${dir} is a ${config.role}, not a ${role}`);
  return { disk, config };
}

export function useNotebook(dir, { now, link }) {
  const { disk, config } = readConfig(dir, 'notebook');
  return openNotebook({ id: config.id, disk, now, link: link ?? createHttpLink(config.hub) });
}

export function useHub(dir, { now }) {
  return openHub({ disk: readConfig(dir, 'hub').disk, now });
}

// Whichever it is: both can list readings.
export function useEither(dir, context) {
  const { config } = readConfig(dir);
  return config.role === 'hub' ? useHub(dir, context) : useNotebook(dir, context);
}
