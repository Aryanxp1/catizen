import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createServer } from '../index.js';

describe('initialConfig coercion', () => {
  it('coerces string booleans in initialConfig', () => {
    const server = createServer({
      routerOptions: {
        ignoreDuplicateSlashes: 'false',
        ignoreTrailingSlash: 'true',
      },
    });
    assert.equal(server.initialConfig.routerOptions.ignoreDuplicateSlashes, false);
    assert.equal(server.initialConfig.routerOptions.ignoreTrailingSlash, true);
  });

  it('supports deprecated top-level router options in initialConfig', () => {
    const server = createServer({ ignoreDuplicateSlashes: 'false' });
    assert.equal(server.initialConfig.routerOptions.ignoreDuplicateSlashes, false);
  });
});
