import { createTimeoutError, HttpClientError } from '../errors.js';
import { createRedirectTransport } from '../transport.js';
import { resolveEffectiveTimeout } from '../timeout.js';

export function httpAdapter(config) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };

    let timeout;
    try {
      timeout = resolveEffectiveTimeout(config);
    } catch (err) {
      return done(reject, err);
    }

    const transport = config.transport || createRedirectTransport(config.maxRedirects ?? 5);
    const req = transport.request(
      {
        url: config.url,
        method: (config.method || 'GET').toUpperCase(),
        headers: config.headers || {},
        body: config.body,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          done(resolve, {
            status: res.statusCode,
            headers: res.headers,
            data: body,
            config,
            request: req,
          });
        });
        res.on('error', (err) => done(reject, new HttpClientError(err.message, 'ERR_NETWORK', config, req)));
      },
    );

    if (timeout) {
      req.setTimeout(timeout, () => {
        req.abort();
        done(reject, createTimeoutError(timeout, config, req));
      });
    }

    req.on('error', (err) => {
      done(reject, new HttpClientError(err.message, err.code || 'ERR_NETWORK', config, req));
    });
  });
}
