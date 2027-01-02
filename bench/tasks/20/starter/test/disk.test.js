import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCell, writeCell } from '../src/disk/cell.js';
import { createFileDisk } from '../src/disk/file-disk.js';
import { openJournal } from '../src/disk/journal.js';
import { createMemDisk } from '../src/disk/mem-disk.js';
import { checksum, openLine, sealLine } from '../src/util/checksum.js';

const code = expected => error => error.code === expected;

test('the checksum is CRC-32 over UTF-8 bytes', () => {
  assert.equal(checksum('123456789'), 'cbf43926');
  assert.equal(checksum(''), '00000000');
  assert.notEqual(checksum('trüb'), checksum('trub'));
});

test('a sealed line opens again, a changed one does not', () => {
  const line = sealLine({ note: 'trüb', value: 1.5 });
  assert.deepEqual(openLine(line), { note: 'trüb', value: 1.5 });
  assert.equal(openLine(line.replace('1.5', '1.6')), undefined);
  assert.equal(openLine(line.slice(0, -1)), undefined);
  assert.equal(openLine(''), undefined);
});

test('a cell holds one value and is damaged when it is not whole', () => {
  const disk = createMemDisk().attach();
  assert.equal(readCell(disk, 'a.json'), null);
  writeCell(disk, 'a.json', { reserved: 50 });
  assert.deepEqual(readCell(disk, 'a.json'), { reserved: 50 });
  disk.write('a.json', disk.read('a.json').slice(0, 15));
  assert.throws(() => readCell(disk, 'a.json'), code('DAMAGED'));
});

test('a journal gives back what was appended, in order', () => {
  const memory = createMemDisk(), journal = openJournal(memory.attach(), 'j');
  journal.append({ n: 1 });
  journal.append({ n: 2 });
  assert.equal(journal.length(), 2);
  assert.deepEqual(openJournal(memory.attach(), 'j').initial, [{ n: 1 }, { n: 2 }]);
});

test('a line cut off at the end of a journal is dropped and does not spoil the next one', () => {
  for (const fraction of [0, 0.3, 0.9]) {
    const memory = createMemDisk(), journal = openJournal(memory.attach(), 'j');
    journal.append({ n: 1 });
    memory.cutAfter(0, fraction);
    assert.throws(() => journal.append({ n: 2 }), code('POWER_CUT'));
    const again = openJournal(memory.attach(), 'j');
    assert.deepEqual(again.initial, [{ n: 1 }]);
    again.append({ n: 3 });
    assert.deepEqual(openJournal(memory.attach(), 'j').initial, [{ n: 1 }, { n: 3 }]);
  }
});

test('a broken line in the middle of a journal is damage, not a cut', () => {
  const memory = createMemDisk(), disk = memory.attach(), journal = openJournal(disk, 'j');
  journal.append({ n: 1 });
  journal.append({ n: 2 });
  disk.write('j', disk.read('j').replace('"n":1', '"n":7'));
  assert.throws(() => openJournal(disk, 'j'), code('DAMAGED'));
});

test('rewriting a journal replaces it as a whole or not at all', () => {
  for (const [fraction, expected] of [[0.2, [{ n: 1 }, { n: 2 }]], [0.8, [{ n: 2 }]]]) {
    const memory = createMemDisk(), journal = openJournal(memory.attach(), 'j');
    journal.append({ n: 1 });
    journal.append({ n: 2 });
    memory.cutAfter(0, fraction);
    assert.throws(() => journal.rewrite([{ n: 2 }]), code('POWER_CUT'));
    assert.deepEqual(openJournal(memory.attach(), 'j').initial, expected);
  }
});

test('after a power cut the old handle is dead and the new one works', () => {
  const memory = createMemDisk({ kept: 'x' }), old = memory.attach();
  memory.cutAfter(1);
  old.write('first', '1');
  assert.throws(() => old.write('second', '2'), code('POWER_CUT'));
  assert.throws(() => old.read('kept'), code('POWER_CUT'));
  const fresh = memory.attach();
  assert.deepEqual(fresh.list(''), ['first', 'kept']);
  fresh.write('second', '2');
  assert.throws(() => memory.cutAfter(-1), code('INVALID'));
});

test('the file disk does the same five things on a real folder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tidewell-disk-'));
  try {
    const disk = createFileDisk(path.join(root, 'data'));
    assert.equal(disk.read('a.json'), null);
    assert.deepEqual(disk.list(''), []);
    disk.write('a.json', 'one');
    disk.append('log/000000001.jsonl', 'zwei\n');
    disk.append('log/000000001.jsonl', 'trüb\n');
    assert.equal(disk.read('log/000000001.jsonl'), 'zwei\ntrüb\n');
    assert.deepEqual(disk.list('log/'), ['log/000000001.jsonl']);
    disk.write('a.json', 'two');
    assert.equal(disk.read('a.json'), 'two');
    disk.remove('a.json');
    disk.remove('a.json');
    assert.deepEqual(disk.list(''), ['log/000000001.jsonl']);
    assert.throws(() => disk.read('../outside'), code('INVALID'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
