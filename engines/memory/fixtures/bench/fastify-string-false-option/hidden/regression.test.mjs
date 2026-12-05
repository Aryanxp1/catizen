import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createServer } from '../index.js';

describe('string boolean router options regression', () => {
  it('treats routerOptions string "false" as disabled in actual routing', async () => {
    const server = createServer({
      routerOptions: {
        ignoreDuplicateSlashes: 'false',
        ignoreTrailingSlash: 'false',
        caseSensitive: 'false',
        useSemicolonDelimiter: 'false',
      },
    });
    server.get('/Admin', () => ({ ok: true }));

    assert.equal(server.initialConfig.routerOptions.ignoreDuplicateSlashes, false);
    assert.equal(server.initialConfig.routerOptions.ignoreTrailingSlash, false);
    assert.equal(server.initialConfig.routerOptions.caseSensitive, false);
    assert.equal(server.initialConfig.routerOptions.useSemicolonDelimiter, false);

    assert.equal((await server.inject({ url: '/admin' })).statusCode, 200);
    assert.equal((await server.inject({ url: '//admin' })).statusCode, 404);
    assert.equal((await server.inject({ url: '/admin/' })).statusCode, 404);
    assert.equal((await server.inject({ url: '/admin;foo=bar' })).statusCode, 404);
  });

  it('treats deprecated top-level string "false" as disabled in actual routing', async () => {
    const server = createServer({
      ignoreDuplicateSlashes: 'false',
      ignoreTrailingSlash: 'false',
    });
    server.get('/users', () => ({ ok: true }));

    assert.equal((await server.inject({ url: '/users' })).statusCode, 200);
    assert.equal((await server.inject({ url: '//users' })).statusCode, 404);
    assert.equal((await server.inject({ url: '/users/' })).statusCode, 404);
  });
});
