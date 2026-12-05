import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createServer } from '../index.js';

describe('router matching', () => {
  it('distinguishes duplicate slashes and trailing slashes by default', async () => {
    const server = createServer();
    server.get('/admin', () => ({ ok: true }));

    assert.equal((await server.inject({ url: '/admin' })).statusCode, 200);
    assert.equal((await server.inject({ url: '//admin' })).statusCode, 404);
    assert.equal((await server.inject({ url: '/admin/' })).statusCode, 404);
  });

  it('respects boolean true options', async () => {
    const server = createServer({
      routerOptions: {
        ignoreDuplicateSlashes: true,
        ignoreTrailingSlash: true,
        caseSensitive: false,
      },
    });
    server.get('/Admin', () => ({ ok: true }));

    assert.equal((await server.inject({ url: '//admin/' })).statusCode, 200);
  });
});
