import { buildInitialConfig } from './config.js';
import { createRouter } from './router.js';

export function createServer(options = {}) {
  const initialConfig = buildInitialConfig(options);

  // Router is built from raw options merged with top-level deprecated flags.
  const rawRouterConfig = {
    caseSensitive: options.routerOptions?.caseSensitive ?? options.caseSensitive ?? true,
    ignoreDuplicateSlashes: options.routerOptions?.ignoreDuplicateSlashes ?? options.ignoreDuplicateSlashes ?? false,
    ignoreTrailingSlash: options.routerOptions?.ignoreTrailingSlash ?? options.ignoreTrailingSlash ?? false,
    useSemicolonDelimiter: options.routerOptions?.useSemicolonDelimiter ?? options.useSemicolonDelimiter ?? false,
  };

  const router = createRouter(rawRouterConfig);

  return {
    initialConfig,
    get(path, handler) {
      router.add('GET', path, handler);
    },
    post(path, handler) {
      router.add('POST', path, handler);
    },
    async inject({ method = 'GET', url }) {
      const route = router.lookup(method, url);
      if (!route) {
        return { statusCode: 404, body: { error: 'Not Found' } };
      }
      const body = await route.handler({ method, url });
      return { statusCode: 200, body };
    },
  };
}
