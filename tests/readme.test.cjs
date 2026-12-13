const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// README.md (English, the main version) and README.zh-CN.md (Chinese) describe the same product: every local file they point at exists,
// they show the same pictures, and they keep the same sections, so one cannot drift from the other unnoticed.
const root = path.join(__dirname, '..');
const readmes = ['README.md', 'README.zh-CN.md'].map(name => ({ name, text: fs.readFileSync(path.join(root, name), 'utf8') }));

// Local targets of src="…", href="…" and Markdown links, without anchors; web addresses and in-page anchors are left out.
function localTargets(text) {
  const found = [...text.matchAll(/(?:src|href)="([^"]+)"|\]\(([^)\s]+)\)/g)].map(match => match[1] ?? match[2]);
  return found.filter(target => !/^[a-z]+:/i.test(target) && !target.startsWith('#')).map(target => target.split('#')[0]);
}
const images = text => localTargets(text).filter(target => target.startsWith('docs/images/')).sort();
const headings = text => text.split('\n').filter(line => /^#{2,3} /.test(line)).map(line => line.match(/^#+/)[0]);

test('every local file a README points at exists', () => {
  for (const { name, text } of readmes) {
    for (const target of localTargets(text)) assert.ok(fs.existsSync(path.join(root, target)), `${name} points at missing ${target}`);
  }
});

test('the English and Chinese READMEs show the same pictures and keep the same sections', () => {
  const [english, chinese] = readmes;
  assert.deepEqual(images(chinese.text).map(target => target.replace(/-zh(\.[^.]+)$/, '$1')), images(english.text));
  assert.deepEqual(headings(chinese.text), headings(english.text));
});
