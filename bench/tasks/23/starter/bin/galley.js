#!/usr/bin/env node
import fs from 'node:fs';
import { layout } from '../src/engine.js';

const column = (value, size) => String(value).padStart(size);

function printLine(line, label) {
  const place = `${column(line.y, 6)}${column(line.x, 6)}${column(line.width, 6)}${column(line.height, 5)}`;
  return `${place}  ${label.padEnd(18)}${line.text}`;
}

function bodyLabel({ block, row, col, line }) {
  return row === null ? `${block}:${line}` : `${block}[${row},${col}]:${line}`;
}

function printPage(page) {
  const lines = [`--- page ${page.number} ---`, '     y     x width   hi  where             text'];
  for (const line of page.body) lines.push(printLine(line, bodyLabel(line)));
  if (page.notes.length) lines.push('  notes');
  for (const line of page.notes) lines.push(printLine(line, `note ${line.note}:${line.line}`));
  return lines.join('\n');
}

const [file, ...rest] = process.argv.slice(2);
if (!file || rest.length) {
  process.stderr.write('USAGE: galley <document.json>\n');
  process.exitCode = 2;
} else {
  try {
    const { pages } = layout(JSON.parse(fs.readFileSync(file, 'utf8')));
    process.stdout.write(`${pages.map(printPage).join('\n\n')}\n`);
  } catch (error) {
    process.stderr.write(`${error.code ?? error.name}: ${error.message}\n`);
    process.exitCode = 1;
  }
}
