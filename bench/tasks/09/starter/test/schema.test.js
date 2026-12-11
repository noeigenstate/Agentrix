import test from 'node:test';
import assert from 'node:assert/strict';
import { validate } from '../src/schema.js';

const brief = result => result.errors.map(error => [error.path, error.keyword]);

test('checks types, required keys and properties', () => {
  const schema = { type: 'object', required: ['id'], properties: { id: { type: 'integer' }, name: { type: 'string' } } };
  assert.deepEqual(validate(schema, { id: 1, name: 'a' }), { valid: true, errors: [] });
  assert.deepEqual(brief(validate(schema, { name: 2 })), [['', 'required'], ['/name', 'type']]);
});

test('checks number bounds and string length', () => {
  assert.equal(validate({ type: 'number', minimum: 0, maximum: 10 }, 5).valid, true);
  assert.deepEqual(brief(validate({ type: 'number', maximum: 10 }, 11)), [['', 'maximum']]);
  assert.deepEqual(brief(validate({ type: 'string', minLength: 3 }, 'ab')), [['', 'minLength']]);
});

test('checks array items and uniqueness', () => {
  const schema = { type: 'array', items: { type: 'string' }, uniqueItems: true };
  assert.equal(validate(schema, ['a', 'b']).valid, true);
  assert.deepEqual(brief(validate(schema, ['a', 1, 'a'])), [['', 'uniqueItems'], ['/1', 'type']]);
});
