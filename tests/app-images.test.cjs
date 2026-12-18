const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createImageTools } = require('../electron/app/images.cjs');
const { PreviewResources } = require('../electron/preview-resources.cjs');

const page = 256 * 1024;
function remotePicture(change) {
  const bytes = Buffer.alloc(2 * page + 3, 1), reads = [];
  bytes.fill(2, page); bytes.fill(3, 2 * page);
  const info = { file: true, realPath: 'a.png', size: bytes.length, modifiedAt: 1, revision: 'one' };
  const connection = { async request(op, { offset, length }) {
    if (op === 'stat' || op === 'preview') return { ...info };
    assert.equal(op, 'read');
    if (length > page) throw new Error('无效的文件读取范围。');
    reads.push([offset, length]);
    const part = bytes.subarray(offset, offset + length);
    return (offset === page && change ? change(part, info) : part).toString('base64');
  } };
  const previewResources = new PreviewResources({ remote: () => connection });
  const { url } = previewResources.open({ kind: 'ssh' }, 'a.png', 'image');
  const nativeImage = { createFromBuffer: data => ({ data, isEmpty: () => false }) };
  const { pictureFrom } = createImageTools({ previewResources, nativeImage });
  return { read: () => pictureFrom(null, url), reads, bytes };
}

test('copying an SSH picture requests 256 KiB pages and exactly the remaining bytes', async () => {
  const { read, reads, bytes } = remotePicture();
  assert.deepEqual((await read()).data, bytes);
  assert.deepEqual(reads, [[0, page], [page, page], [2 * page, 3]]);
});

test('copying an SSH picture rejects incomplete, oversized or mixed file revisions', async () => {
  for (const change of [part => part.subarray(1), () => Buffer.alloc(0), part => Buffer.concat([part, Buffer.from([0])]),
    (part, info) => { info.size++; return part; }, (part, info) => { info.revision = 'two'; return part.fill(4); }]) {
    await assert.rejects(remotePicture(change).read(), /远程文件已变化/);
  }
});
