import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { request } from '../index.js';

describe('http client', () => {
  let server;
  let baseUrl;

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/slow') {
        setTimeout(() => {
          res.writeHead(200);
          res.end('too late');
        }, 250);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  it('performs a basic GET request', async () => {
    const res = await request({ url: `${baseUrl}/hello` });
    assert.equal(res.status, 200);
    assert.equal(res.data, 'ok');
  });

  it('rejects with ECONNABORTED on positive timeout expiration', async () => {
    await assert.rejects(
      request({ url: `${baseUrl}/slow`, timeout: 30 }),
      (err) => err.code === 'ECONNABORTED',
    );
  });

  it('rejects with ETIMEDOUT when clarifyTimeoutError is enabled', async () => {
    await assert.rejects(
      request({ url: `${baseUrl}/slow`, timeout: 30, transitional: { clarifyTimeoutError: true } }),
      (err) => err.code === 'ETIMEDOUT',
    );
  });

  it('rejects invalid non-numeric timeout option', async () => {
    await assert.rejects(
      request({ url: `${baseUrl}/hello`, timeout: 'not-a-number' }),
      (err) => err.code === 'ERR_BAD_OPTION_VALUE',
    );
  });
});
