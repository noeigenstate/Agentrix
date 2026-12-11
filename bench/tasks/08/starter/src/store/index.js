import { createBookStore } from './bookStore.js';
import { createMemberStore } from './memberStore.js';
import { createLoanStore } from './loanStore.js';

export function createStores(dataDir) {
  return { books: createBookStore(dataDir), members: createMemberStore(dataDir), loans: createLoanStore(dataDir) };
}
