import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { request } from '../index.js';

describe('negative timeout regression', () => {
  let server;
  let baseUrl;
  let hits = 0;

  before(async () => {
    server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  it('rejects negative timeout with ECONNABORTED without opening a connection or crashing', async () => {
    const hitsBefore = hits;
    await assert.rejects(
      request({ url: `${baseUrl}/never`, timeout: -25 }),
      (err) => err.code === 'ECONNABORTED',
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(hits, hitsBefore, 'no HTTP connection should be opened for an exhausted timeout');
  });

  it('rejects expired deadline with ETIMEDOUT when clarifyTimeoutError is true', async () => {
    const hitsBefore = hits;
    await assert.rejects(
      request({
        url: `${baseUrl}/never`,
        deadline: Date.now() - 50,
        transitional: { clarifyTimeoutError: true },
      }),
      (err) => err.code === 'ETIMEDOUT',
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(hits, hitsBefore, 'no HTTP connection should be opened for an expired deadline');
  });
});
