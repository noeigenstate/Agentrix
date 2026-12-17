import fs from 'node:fs';
import { openDatabase } from '../../src/index.js';

const [, , dir, mode, option] = process.argv;
const limit = option === undefined ? Infinity : Number(option.slice(6));
if (!dir || !['counter', 'transfer', 'checkpoint'].includes(mode)
    || (option !== undefined && (!/^limit=\d+$/.test(option) || !Number.isSafeInteger(limit)))) {
  throw new Error('usage: sigkill-worker.js <dbDir> <counter|transfer|checkpoint> [limit=N]');
}

const db = openDatabase(dir);
try {
  db.exec('CREATE TABLE IF NOT EXISTS commits (seq INTEGER PRIMARY KEY, payload TEXT)');
  if (mode === 'transfer') {
    db.exec('CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL)');
    db.exec('INSERT INTO accounts VALUES (1, 5000), (2, 5000) ON CONFLICT (id) DO NOTHING');
  }
  const start = db.exec('SELECT MAX(seq) FROM commits').rows[0][0] ?? 0;
  for (let i = 1; i <= limit; i += 1) {
    const seq = start + i;
    const tx = db.begin();
    if (mode === 'transfer') {
      // Reverse direction every 5,000 transfers so the loop can run indefinitely.
      const from = (seq - 1) % 10_000 < 5000 ? 1 : 2;
      tx.exec('UPDATE accounts SET balance = balance - 1 WHERE id = ?', [from]);
      tx.exec('UPDATE accounts SET balance = balance + 1 WHERE id = ?', [3 - from]);
    }
    const payload = mode === 'counter' ? String(seq).padStart(4096, 'x') : null;
    tx.exec('INSERT INTO commits VALUES (?, ?)', [seq, payload]);
    tx.commit();
    fs.writeSync(1, 'COMMIT ' + seq + '\n');
    if (mode === 'checkpoint' && seq % 10 === 0) db.checkpoint();
  }
  fs.writeSync(1, 'DONE\n');
} finally {
  db.close();
}
