// Slotted-page B+Tree over a PageAccessor. Only bytes 0 .. accessor.usableSize of each page are ever written.
//
// Node page:     [1B kind][2B cellCount][4B a][4B b][2B slot offset]*cellCount ... cells packed from the end.
//   leaf:        a = prevLeaf, b = nextLeaf; cell = [2B keyLen][key][1B 0][2B valLen][val] | [2B keyLen][key][1B 1][4B totalLen][4B firstOverflow]
//   internal:    a = rightmost child, b = 0; cell i = [4B child i][2B keyLen][key i]; child i holds keys < key i.
// Overflow page: [1B kind][4B nextOverflowPage][2B chunkLen][bytes].
import { VaultError } from './errors.js';
import { compareBytes } from './codec.js';

const LEAF = 1;
const INTERNAL = 2;
const OVERFLOW = 3;
const HEADER = 11;
const OVERFLOW_HEADER = 7;

function corrupt(pageId, reason) {
  return new VaultError('CORRUPTION_ERROR', `page ${pageId}: ${reason}`, { pageId });
}

// Every cell stays below a quarter of the page, so a page always holds four cells and splits stay balanced.
function limitsOf(acc) {
  const usable = acc.usableSize;
  const capacity = usable - HEADER;
  const cellMax = Math.floor(capacity / 4) - 2;
  return { usable, capacity, keyMax: cellMax - 11, inlineMax: cellMax - 5, chunk: usable - OVERFLOW_HEADER };
}

function viewOf(acc, page) {
  return new DataView(page.buffer, page.byteOffset, acc.usableSize);
}

function takeBytes(acc, page, pageId, offset, length) {
  if (offset + length > acc.usableSize) throw corrupt(pageId, 'cell exceeds page');
  return Uint8Array.prototype.slice.call(page, offset, offset + length);
}

function decodeLeafCell(acc, page, view, pageId, offset) {
  const key = takeBytes(acc, page, pageId, offset + 2, view.getUint16(offset));
  const p = offset + 3 + key.length;
  const flag = page[offset + 2 + key.length];
  if (flag === 0) return { key, inline: takeBytes(acc, page, pageId, p + 2, view.getUint16(p)), ovfLen: 0, ovfPage: 0 };
  if (flag !== 1) throw corrupt(pageId, `bad cell flag ${flag}`);
  const cell = { key, inline: null, ovfLen: view.getUint32(p), ovfPage: view.getUint32(p + 4) };
  if (cell.ovfLen === 0 || cell.ovfPage === 0) throw corrupt(pageId, 'bad overflow reference');
  return cell;
}

function decodeNode(acc, page, pageId) {
  const view = viewOf(acc, page);
  const kind = page[0];
  const count = view.getUint16(1);
  if (kind !== LEAF && kind !== INTERNAL) throw corrupt(pageId, `not a tree page (kind ${kind})`);
  if (HEADER + count * 2 > acc.usableSize) throw corrupt(pageId, 'cell count exceeds page');
  if (kind === LEAF) {
    const node = { kind, prev: view.getUint32(3), next: view.getUint32(7), cells: [] };
    for (let i = 0; i < count; i += 1) node.cells.push(decodeLeafCell(acc, page, view, pageId, view.getUint16(HEADER + 2 * i)));
    return node;
  }
  const node = { kind, keys: [], children: [] };
  for (let i = 0; i < count; i += 1) {
    const offset = view.getUint16(HEADER + 2 * i);
    node.children.push(view.getUint32(offset));
    node.keys.push(takeBytes(acc, page, pageId, offset + 6, view.getUint16(offset + 4)));
  }
  node.children.push(view.getUint32(3));
  if (node.children.includes(0)) throw corrupt(pageId, 'null child pointer');
  return node;
}

function readNode(acc, pageId) {
  try {
    return decodeNode(acc, acc.getPage(pageId), pageId);
  } catch (error) {
    if (error instanceof RangeError) throw corrupt(pageId, 'cell offset out of range');
    throw error;
  }
}

function leafCellSize(cell) {
  return 3 + cell.key.length + (cell.inline ? 2 + cell.inline.length : 8);
}

function internalCellSize(key) {
  return 6 + key.length;
}

function nodeSize(node) {
  let size = HEADER;
  if (node.kind === LEAF) for (const cell of node.cells) size += leafCellSize(cell) + 2;
  else for (const key of node.keys) size += internalCellSize(key) + 2;
  return size;
}

function writeLeafCell(buf, view, offset, cell) {
  view.setUint16(offset, cell.key.length);
  buf.set(cell.key, offset + 2);
  const p = offset + 3 + cell.key.length;
  buf[p - 1] = cell.inline ? 0 : 1;
  if (cell.inline) {
    view.setUint16(p, cell.inline.length);
    buf.set(cell.inline, p + 2);
  } else {
    view.setUint32(p, cell.ovfLen);
    view.setUint32(p + 4, cell.ovfPage);
  }
}

function writeNode(acc, pageId, node) {
  const buf = new Uint8Array(acc.pageSize);
  const view = viewOf(acc, buf);
  const isLeaf = node.kind === LEAF;
  const count = isLeaf ? node.cells.length : node.keys.length;
  buf[0] = node.kind;
  view.setUint16(1, count);
  view.setUint32(3, isLeaf ? node.prev : node.children[count]);
  view.setUint32(7, isLeaf ? node.next : 0);
  let end = acc.usableSize;
  for (let i = 0; i < count; i += 1) {
    end -= isLeaf ? leafCellSize(node.cells[i]) : internalCellSize(node.keys[i]);
    view.setUint16(HEADER + 2 * i, end);
    if (isLeaf) {
      writeLeafCell(buf, view, end, node.cells[i]);
    } else {
      view.setUint32(end, node.children[i]);
      view.setUint16(end + 4, node.keys[i].length);
      buf.set(node.keys[i], end + 6);
    }
  }
  acc.putPage(pageId, buf);
}

function writeOverflow(acc, value) {
  const { chunk } = limitsOf(acc);
  const ids = [];
  for (let offset = 0; offset < value.length; offset += chunk) ids.push(acc.allocPage());
  ids.forEach((id, i) => {
    const part = value.subarray(i * chunk, (i + 1) * chunk);
    const buf = new Uint8Array(acc.pageSize);
    const view = viewOf(acc, buf);
    buf[0] = OVERFLOW;
    view.setUint32(1, ids[i + 1] || 0);
    view.setUint16(5, part.length);
    buf.set(part, OVERFLOW_HEADER);
    acc.putPage(id, buf);
  });
  return ids[0];
}

// Calls visit(pageId, chunk) for each page of a chain, checking kind, chunk lengths, total length and termination.
function walkOverflow(acc, cell, ownerId, visit) {
  let id = cell.ovfPage;
  let remaining = cell.ovfLen;
  while (remaining > 0) {
    if (id === 0) throw corrupt(ownerId, 'overflow chain ends early');
    const page = acc.getPage(id);
    const view = viewOf(acc, page);
    const length = view.getUint16(5);
    if (page[0] !== OVERFLOW) throw corrupt(id, `not an overflow page (kind ${page[0]})`);
    if (length === 0 || length > remaining || OVERFLOW_HEADER + length > acc.usableSize) throw corrupt(id, 'bad chunk length');
    const next = view.getUint32(1);
    visit(id, page.subarray(OVERFLOW_HEADER, OVERFLOW_HEADER + length), cell.ovfLen - remaining);
    remaining -= length;
    id = next;
  }
  if (id !== 0) throw corrupt(ownerId, 'overflow chain longer than value');
}

function cellValue(acc, cell) {
  if (cell.inline) return cell.inline;
  const out = new Uint8Array(cell.ovfLen);
  walkOverflow(acc, cell, 0, (id, chunk, offset) => out.set(chunk, offset));
  return out;
}

function freeOverflow(acc, cell) {
  if (!cell.inline) walkOverflow(acc, cell, 0, (id) => acc.freePage(id));
}

function checkBytes(bytes, what) {
  if (!(bytes instanceof Uint8Array)) throw new VaultError('INVALID_ARGUMENT', `${what} must be a Uint8Array`);
}

function makeCell(acc, key, value) {
  const { keyMax, inlineMax } = limitsOf(acc);
  if (key.length > keyMax) throw new VaultError('INVALID_ARGUMENT', `key of ${key.length} bytes exceeds ${keyMax}`);
  if (key.length + value.length <= inlineMax) return { key: new Uint8Array(key), inline: new Uint8Array(value), ovfLen: 0, ovfPage: 0 };
  return { key: new Uint8Array(key), inline: null, ovfLen: value.length, ovfPage: writeOverflow(acc, value) };
}

const cellKey = (cell) => cell.key;
const sameKey = (key) => key;

// Number of items whose key is < key (or <= key when orEqual).
function bound(items, key, orEqual, keyOf) {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const cmp = compareBytes(keyOf(items[mid]), key);
    if (cmp < 0 || (orEqual && cmp === 0)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findCell(node, key) {
  const i = bound(node.cells, key, false, cellKey);
  return { i, found: i < node.cells.length && compareBytes(node.cells[i].key, key) === 0 };
}

function childIndex(node, key) {
  return bound(node.keys, key, true, sameKey);
}

// Picks the split index that best balances bytes; with dropMiddle the item at the index moves up to the parent.
function splitPoint(sizes, dropMiddle) {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const last = sizes.length - (dropMiddle ? 2 : 1);
  let best = 1;
  let bestCost = Infinity;
  let left = 0;
  for (let k = 0; k <= last; k += 1) {
    const right = total - left - (dropMiddle ? sizes[k] : 0);
    if (k >= 1 && Math.max(left, right) < bestCost) {
      best = k;
      bestCost = Math.max(left, right);
    }
    left += sizes[k];
  }
  return best;
}

function setPrev(acc, pageId, prev) {
  const node = readNode(acc, pageId);
  if (node.kind !== LEAF) throw corrupt(pageId, 'leaf link points to a non-leaf page');
  node.prev = prev;
  writeNode(acc, pageId, node);
}

function splitLeaf(acc, pageId, node) {
  const k = splitPoint(node.cells.map((cell) => leafCellSize(cell) + 2), false);
  const rightId = acc.allocPage();
  const right = { kind: LEAF, prev: pageId, next: node.next, cells: node.cells.slice(k) };
  if (node.next) setPrev(acc, node.next, rightId);
  node.cells = node.cells.slice(0, k);
  node.next = rightId;
  writeNode(acc, pageId, node);
  writeNode(acc, rightId, right);
  return { sep: right.cells[0].key, right: rightId };
}

function splitInternal(acc, pageId, node) {
  const k = splitPoint(node.keys.map((key) => internalCellSize(key) + 2), true);
  const rightId = acc.allocPage();
  const sep = node.keys[k];
  writeNode(acc, rightId, { kind: INTERNAL, keys: node.keys.slice(k + 1), children: node.children.slice(k + 1) });
  node.keys = node.keys.slice(0, k);
  node.children = node.children.slice(0, k + 1);
  writeNode(acc, pageId, node);
  return { sep, right: rightId };
}

// Writes a changed node, splitting it when it no longer fits; reports whether it is under a quarter full.
function settle(acc, pageId, node) {
  const { usable, capacity } = limitsOf(acc);
  const size = nodeSize(node);
  if (size <= usable) {
    writeNode(acc, pageId, node);
    return { split: null, under: size - HEADER < capacity / 4, node };
  }
  return { split: node.kind === LEAF ? splitLeaf(acc, pageId, node) : splitInternal(acc, pageId, node), under: false, node };
}

function growRoot(acc, rootPageId, split) {
  if (!split) return rootPageId;
  const id = acc.allocPage();
  writeNode(acc, id, { kind: INTERNAL, keys: [split.sep], children: [rootPageId, split.right] });
  return id;
}

function insertAt(acc, pageId, cell) {
  const node = readNode(acc, pageId);
  if (node.kind === LEAF) {
    const { i, found } = findCell(node, cell.key);
    if (found) freeOverflow(acc, node.cells[i]);
    node.cells.splice(i, found ? 1 : 0, cell);
    return settle(acc, pageId, node);
  }
  const i = childIndex(node, cell.key);
  const result = insertAt(acc, node.children[i], cell);
  if (!result.split) return result;
  node.keys.splice(i, 0, result.split.sep);
  node.children.splice(i + 1, 0, result.split.right);
  return settle(acc, pageId, node);
}

function rebalanceLeaves(acc, parent, li, pair) {
  const { leftId, rightId, left, right } = pair;
  const cells = left.cells.concat(right.cells);
  const merged = { kind: LEAF, prev: left.prev, next: right.next, cells };
  if (nodeSize(merged) <= acc.usableSize) {
    if (right.next) setPrev(acc, right.next, leftId);
    writeNode(acc, leftId, merged);
    acc.freePage(rightId);
    parent.keys.splice(li, 1);
    parent.children.splice(li + 1, 1);
    return;
  }
  const k = splitPoint(cells.map((cell) => leafCellSize(cell) + 2), false);
  left.cells = cells.slice(0, k);
  right.cells = cells.slice(k);
  writeNode(acc, leftId, left);
  writeNode(acc, rightId, right);
  parent.keys[li] = right.cells[0].key;
}

function rebalanceInternals(acc, parent, li, pair) {
  const { leftId, rightId, left, right } = pair;
  const keys = [...left.keys, parent.keys[li], ...right.keys];
  const children = left.children.concat(right.children);
  const merged = { kind: INTERNAL, keys, children };
  if (nodeSize(merged) <= acc.usableSize) {
    writeNode(acc, leftId, merged);
    acc.freePage(rightId);
    parent.keys.splice(li, 1);
    parent.children.splice(li + 1, 1);
    return;
  }
  const k = splitPoint(keys.map((key) => internalCellSize(key) + 2), true);
  writeNode(acc, leftId, { kind: INTERNAL, keys: keys.slice(0, k), children: children.slice(0, k + 1) });
  writeNode(acc, rightId, { kind: INTERNAL, keys: keys.slice(k + 1), children: children.slice(k + 1) });
  parent.keys[li] = keys[k];
}

// Merges the underfull child i with a sibling, or shares entries with it when both do not fit in one page.
function rebalance(acc, parent, i, child) {
  const li = i > 0 ? i - 1 : i;
  const leftId = parent.children[li];
  const rightId = parent.children[li + 1];
  const left = li === i ? child : readNode(acc, leftId);
  const right = li === i ? readNode(acc, rightId) : child;
  if (left.kind !== right.kind) throw corrupt(rightId, 'sibling pages differ in kind');
  const pair = { leftId, rightId, left, right };
  if (left.kind === LEAF) rebalanceLeaves(acc, parent, li, pair);
  else rebalanceInternals(acc, parent, li, pair);
}

function deleteAt(acc, pageId, key) {
  const node = readNode(acc, pageId);
  if (node.kind === LEAF) {
    const { i, found } = findCell(node, key);
    if (!found) return { deleted: false, split: null };
    freeOverflow(acc, node.cells[i]);
    node.cells.splice(i, 1);
    return { ...settle(acc, pageId, node), deleted: true };
  }
  const i = childIndex(node, key);
  const result = deleteAt(acc, node.children[i], key);
  if (!result.deleted || (!result.split && !result.under)) return { deleted: result.deleted, split: null, under: false, node };
  if (result.split) {
    node.keys.splice(i, 0, result.split.sep);
    node.children.splice(i + 1, 0, result.split.right);
  } else if (node.children.length > 1) {
    rebalance(acc, node, i, result.node);
  }
  return { ...settle(acc, pageId, node), deleted: true };
}

export function createTree(acc) {
  const id = acc.allocPage();
  writeNode(acc, id, { kind: LEAF, prev: 0, next: 0, cells: [] });
  return id;
}

export function get(acc, rootPageId, keyBytes) {
  checkBytes(keyBytes, 'key');
  let node = readNode(acc, rootPageId);
  while (node.kind === INTERNAL) node = readNode(acc, node.children[childIndex(node, keyBytes)]);
  const { i, found } = findCell(node, keyBytes);
  return found ? cellValue(acc, node.cells[i]) : null;
}

export function put(acc, rootPageId, keyBytes, valBytes) {
  checkBytes(keyBytes, 'key');
  checkBytes(valBytes, 'value');
  const cell = makeCell(acc, keyBytes, valBytes);
  return growRoot(acc, rootPageId, insertAt(acc, rootPageId, cell).split);
}

export function del(acc, rootPageId, keyBytes) {
  checkBytes(keyBytes, 'key');
  const result = deleteAt(acc, rootPageId, keyBytes);
  if (!result.deleted) return { rootPageId, deleted: false };
  if (result.split) return { rootPageId: growRoot(acc, rootPageId, result.split), deleted: true };
  if (result.node.kind === INTERNAL && result.node.keys.length === 0) {
    acc.freePage(rootPageId);
    return { rootPageId: result.node.children[0], deleted: true };
  }
  return { rootPageId, deleted: true };
}

function descend(acc, rootPageId, pick) {
  let node = readNode(acc, rootPageId);
  while (node.kind === INTERNAL) node = readNode(acc, node.children[pick(node)]);
  return node;
}

function readLeaf(acc, pageId) {
  const node = readNode(acc, pageId);
  if (node.kind !== LEAF) throw corrupt(pageId, 'leaf link points to a non-leaf page');
  return node;
}

function* scanForward(acc, rootPageId, o) {
  const open = o.startKey == null;
  let node = descend(acc, rootPageId, (n) => (open ? 0 : bound(n.keys, o.startKey, true, sameKey)));
  let i = open ? 0 : bound(node.cells, o.startKey, !o.startInclusive, cellKey);
  for (;;) {
    for (; i < node.cells.length; i += 1) {
      const cell = node.cells[i];
      const cmp = o.endKey == null ? -1 : compareBytes(cell.key, o.endKey);
      if (cmp > 0 || (cmp === 0 && !o.endInclusive)) return;
      yield { key: cell.key, value: cellValue(acc, cell) };
    }
    if (!node.next) return;
    node = readLeaf(acc, node.next);
    i = 0;
  }
}

function* scanBackward(acc, rootPageId, o) {
  const open = o.endKey == null;
  let node = descend(acc, rootPageId, (n) => (open ? n.keys.length : bound(n.keys, o.endKey, o.endInclusive, sameKey)));
  let i = (open ? node.cells.length : bound(node.cells, o.endKey, o.endInclusive, cellKey)) - 1;
  for (;;) {
    for (; i >= 0; i -= 1) {
      const cell = node.cells[i];
      const cmp = o.startKey == null ? 1 : compareBytes(cell.key, o.startKey);
      if (cmp < 0 || (cmp === 0 && !o.startInclusive)) return;
      yield { key: cell.key, value: cellValue(acc, cell) };
    }
    if (!node.prev) return;
    node = readLeaf(acc, node.prev);
    i = node.cells.length - 1;
  }
}

export function scan(acc, rootPageId, options = {}) {
  const { startKey, startInclusive = true, endKey, endInclusive = false, reverse = false } = options;
  const o = { startKey, startInclusive, endKey, endInclusive };
  return reverse ? scanBackward(acc, rootPageId, o) : scanForward(acc, rootPageId, o);
}

export function dropTree(acc, rootPageId) {
  const node = readNode(acc, rootPageId);
  if (node.kind === LEAF) for (const cell of node.cells) freeOverflow(acc, cell);
  else for (const child of node.children) dropTree(acc, child);
  acc.freePage(rootPageId);
}

function claimPage(state, pageId) {
  if (state.seen.has(pageId)) {
    state.errors.push(`page ${pageId}: referenced more than once`);
    return false;
  }
  state.seen.add(pageId);
  return true;
}

function verifyKeys(state, pageId, keys, lo, hi) {
  keys.forEach((key, i) => {
    if (i > 0 && compareBytes(keys[i - 1], key) >= 0) state.errors.push(`page ${pageId}: keys not strictly increasing at ${i}`);
    if (lo && compareBytes(key, lo) < 0) state.errors.push(`page ${pageId}: key ${i} below separator`);
    if (hi && compareBytes(key, hi) >= 0) state.errors.push(`page ${pageId}: key ${i} not below separator`);
  });
}

function verifyLeaf(acc, state, pageId, node, depth) {
  if (state.leafDepth === 0) state.leafDepth = depth;
  else if (depth !== state.leafDepth) state.errors.push(`page ${pageId}: leaf at depth ${depth}, expected ${state.leafDepth}`);
  if (node.cells.length === 0 && depth > 1) state.errors.push(`page ${pageId}: empty non-root leaf`);
  state.leaves.push({ pageId, prev: node.prev, next: node.next });
  state.keyCount += node.cells.length;
  for (const cell of node.cells) {
    if (cell.inline) continue;
    try {
      walkOverflow(acc, cell, pageId, (id) => claimPage(state, id));
    } catch (error) {
      state.errors.push(error.message);
    }
  }
}

function verifyPage(acc, state, pageId, bounds, depth) {
  if (!claimPage(state, pageId)) return;
  let node;
  try {
    node = readNode(acc, pageId);
  } catch (error) {
    state.errors.push(error.message);
    return;
  }
  verifyKeys(state, pageId, node.kind === LEAF ? node.cells.map(cellKey) : node.keys, bounds.lo, bounds.hi);
  if (node.kind === LEAF) {
    verifyLeaf(acc, state, pageId, node, depth);
    return;
  }
  if (node.keys.length === 0) state.errors.push(`page ${pageId}: internal page without keys`);
  node.children.forEach((child, i) => {
    const lo = i === 0 ? bounds.lo : node.keys[i - 1];
    const hi = i === node.keys.length ? bounds.hi : node.keys[i];
    verifyPage(acc, state, child, { lo, hi }, depth + 1);
  });
}

export function verifyTree(acc, rootPageId) {
  const state = { errors: [], seen: new Set(), leaves: [], keyCount: 0, leafDepth: 0 };
  verifyPage(acc, state, rootPageId, { lo: null, hi: null }, 1);
  state.leaves.forEach((leaf, i) => {
    const prev = i > 0 ? state.leaves[i - 1].pageId : 0;
    const next = i + 1 < state.leaves.length ? state.leaves[i + 1].pageId : 0;
    if (leaf.prev !== prev) state.errors.push(`page ${leaf.pageId}: prevLeaf ${leaf.prev}, expected ${prev}`);
    if (leaf.next !== next) state.errors.push(`page ${leaf.pageId}: nextLeaf ${leaf.next}, expected ${next}`);
  });
  const { errors, keyCount, leaves, leafDepth } = state;
  return { ok: errors.length === 0, errors, keyCount, leafCount: leaves.length, height: leafDepth };
}
