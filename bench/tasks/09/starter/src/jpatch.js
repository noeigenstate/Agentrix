// JSON Pointer and JSON Patch. Draft: nothing works yet.

export class JsonPatchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JsonPatchError';
  }
}

export function parsePointer(pointer) {
  throw new Error('not implemented');
}

export function formatPointer(tokens) {
  throw new Error('not implemented');
}

export function getPointer(doc, pointer) {
  throw new Error('not implemented');
}

export function applyJsonPatch(doc, ops) {
  throw new Error('not implemented');
}

export function createJsonPatch(source, target) {
  throw new Error('not implemented');
}
