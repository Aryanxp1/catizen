export const BOOLEAN_ROUTER_OPTIONS = [
  'caseSensitive',
  'ignoreDuplicateSlashes',
  'ignoreTrailingSlash',
  'useSemicolonDelimiter',
];

function coerceBoolean(val, fallback) {
  if (val === undefined) return fallback;
  if (typeof val === 'boolean') return val;
  if (val === 'true') return true;
  if (val === 'false') return false;
  return Boolean(val);
}

export function buildInitialConfig(options = {}) {
  const rawRouterOpts = options.routerOptions || {};
  const routerOptions = {
    caseSensitive: coerceBoolean(rawRouterOpts.caseSensitive ?? options.caseSensitive, true),
    ignoreDuplicateSlashes: coerceBoolean(rawRouterOpts.ignoreDuplicateSlashes ?? options.ignoreDuplicateSlashes, false),
    ignoreTrailingSlash: coerceBoolean(rawRouterOpts.ignoreTrailingSlash ?? options.ignoreTrailingSlash, false),
    useSemicolonDelimiter: coerceBoolean(rawRouterOpts.useSemicolonDelimiter ?? options.useSemicolonDelimiter, false),
  };

  return {
    logger: Boolean(options.logger),
    routerOptions,
  };
}
