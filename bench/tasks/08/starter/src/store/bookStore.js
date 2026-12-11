import path from 'node:path';
import { createCollection } from './jsonFile.js';

// Books in `books.json`: { id: 'BK-0001', isbn, title, author, totalCopies, tags, archived, createdAt, updatedAt }.
export function createBookStore(dataDir) {
  const books = createCollection(path.join(dataDir, 'books.json'), 'BK');
  return { ...books, getByIsbn: isbn => books.list(book => book.isbn === isbn)[0] ?? null };
}
