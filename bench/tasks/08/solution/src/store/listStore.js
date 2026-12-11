import path from 'node:path';
import { createCollection } from './jsonFile.js';

// Reading lists in `lists.json`: { id: 'RL-0001', slug, title, description, tags, bookIds, createdAt, updatedAt }.
export function createListStore(dataDir) {
  const lists = createCollection(path.join(dataDir, 'lists.json'), 'RL');
  return { ...lists, getBySlug: slug => lists.list(list => list.slug === slug)[0] ?? null };
}
