// Line diffs and unified patches. Draft: nothing works yet.

export class PatchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PatchError';
  }
}

export function diffLines(oldText, newText) {
  throw new Error('not implemented');
}

export function createPatch(oldText, newText, { oldName = 'a', newName = 'b', context = 3 } = {}) {
  throw new Error('not implemented');
}

export function parsePatch(patchText) {
  throw new Error('not implemented');
}

export function applyPatch(oldText, patchText) {
  throw new Error('not implemented');
}

export function reversePatch(patchText) {
  throw new Error('not implemented');
}
