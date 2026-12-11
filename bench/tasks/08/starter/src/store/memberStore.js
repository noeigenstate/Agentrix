import path from 'node:path';
import { createCollection } from './jsonFile.js';

export const MEMBER_STATUSES = ['active', 'frozen'];

// Members in `members.json`: { id: 'MB-0001', name, email, status: 'active' | 'frozen', maxLoans, createdAt, updatedAt }.
export function createMemberStore(dataDir) {
  const members = createCollection(path.join(dataDir, 'members.json'), 'MB');
  return { ...members, getByEmail: email => members.list(member => member.email === email)[0] ?? null };
}
