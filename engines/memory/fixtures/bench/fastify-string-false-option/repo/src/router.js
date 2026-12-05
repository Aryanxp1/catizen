export function createRouter(routerConfig = {}) {
  const caseSensitive = routerConfig.caseSensitive ?? true;
  const ignoreDuplicateSlashes = Boolean(routerConfig.ignoreDuplicateSlashes);
  const ignoreTrailingSlash = Boolean(routerConfig.ignoreTrailingSlash);
  const useSemicolonDelimiter = Boolean(routerConfig.useSemicolonDelimiter);

  const routes = [];

  function normalizePath(path) {
    let normalized = path;
    if (useSemicolonDelimiter) {
      const semi = normalized.indexOf(';');
      if (semi !== -1) normalized = normalized.slice(0, semi);
    }
    if (ignoreDuplicateSlashes) {
      normalized = normalized.replace(/\/{2,}/g, '/');
    }
    if (ignoreTrailingSlash && normalized.length > 1 && normalized.endsWith('/')) {
      normalized = normalized.slice(0, -1);
    }
    if (!caseSensitive) {
      normalized = normalized.toLowerCase();
    }
    return normalized;
  }

  return {
    add(method, path, handler) {
      routes.push({
        method: method.toUpperCase(),
        pattern: normalizePath(path),
        handler,
      });
    },
    lookup(method, url) {
      const cleanUrl = url.split('?')[0];
      const normalized = normalizePath(cleanUrl);
      const upper = method.toUpperCase();
      return routes.find((r) => r.method === upper && r.pattern === normalized) || null;
    },
  };
}
