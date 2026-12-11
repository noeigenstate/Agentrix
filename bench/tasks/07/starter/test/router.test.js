import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/router.js';

test('matches static and :id routes', () => {
  const router = createRouter();
  router.add('GET', '/users', 'list');
  router.add('GET', '/users/:id', 'show');
  assert.equal(router.match('GET', '/users').handler, 'list');
  assert.deepEqual(router.match('GET', '/users/42').params, { id: '42' });
  assert.equal(router.match('GET', '/teams'), null);
});

test('parses a simple query string', () => {
  const router = createRouter();
  router.add('GET', '/search', 'search');
  assert.deepEqual(router.match('GET', '/search?q=cats&page=2').query, { q: 'cats', page: '2' });
});

test('builds a URL from a route name', () => {
  const router = createRouter();
  router.add('GET', '/users/:id/posts', 'posts', { name: 'userPosts' });
  assert.equal(router.buildUrl('userPosts', { id: 7 }, { sort: 'new' }), '/users/7/posts?sort=new');
});
