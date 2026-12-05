export function createTtlLruCache({ max = 2, ttlMs = 1000, now = () => Date.now() } = {}) {
  if (!Number.isInteger(max) || max < 1) throw new RangeError('max must be a positive integer');

  const entries = new Map();

  function get(key) {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (now() >= entry.expiresAt) {
      entries.delete(key);
      return undefined;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry.value;
  }

  function set(key, value) {
    const existing = entries.get(key);
    if (existing) {
      existing.value = value;
      return;
    }

    entries.set(key, { value, expiresAt: now() + ttlMs });
    if (entries.size > max) {
      const oldest = entries.keys().next().value;
      entries.delete(oldest);
    }
  }

  function has(key) {
    return get(key) !== undefined;
  }

  function size() {
    return entries.size;
  }

  function keys() {
    return [...entries.keys()];
  }

  return { get, set, has, size, keys };
}
