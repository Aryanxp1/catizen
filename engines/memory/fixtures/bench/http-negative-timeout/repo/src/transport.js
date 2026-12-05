import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';

export function createRedirectTransport(maxRedirects = 5) {
  return {
    request(options, onResponse) {
      const proxy = new EventEmitter();
      let currentReq = null;
      let timeoutMs = 0;
      let timeoutHandler = null;
      let aborted = false;

      proxy.setTimeout = (ms, cb) => {
        timeoutMs = ms;
        timeoutHandler = cb;
        if (currentReq) {
          currentReq.setTimeout(ms, cb);
        }
        return proxy;
      };

      proxy.abort = () => {
        aborted = true;
        currentReq?.destroy();
      };

      const dispatch = (targetUrl, hopsLeft) => {
        if (aborted) return;
        const parsed = new URL(targetUrl);
        const mod = parsed.protocol === 'https:' ? https : http;
        const req = mod.request(parsed, { method: options.method, headers: options.headers }, (res) => {
          if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && hopsLeft > 0) {
            res.resume();
            const nextUrl = new URL(res.headers.location, parsed).toString();
            dispatch(nextUrl, hopsLeft - 1);
            return;
          }
          onResponse(res);
        });
        currentReq = req;
        req.on('error', (err) => proxy.emit('error', err));
        if (timeoutMs) {
          // Applied asynchronously inside the socket/transport tick just like redirect-following wrappers.
          setImmediate(() => {
            if (!aborted && !req.destroyed) {
              req.setTimeout(timeoutMs, timeoutHandler);
            }
          });
        }
        if (options.body) req.write(options.body);
        req.end();
      };

      setImmediate(() => dispatch(options.url, maxRedirects));
      return proxy;
    },
  };
}
