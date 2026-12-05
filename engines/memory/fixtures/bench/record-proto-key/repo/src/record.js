import { ValidationError } from './errors.js';

function readEntries(input) {
  if (input instanceof Map) {
    return [...input.entries()];
  }
  if (Array.isArray(input)) {
    return input;
  }
  if (input && typeof input === 'object') {
    return Object.entries(input);
  }
  throw new ValidationError('Expected object, array of entries, or Map for record');
}

export function parseRecord(keySchema, valueSchema, input) {
  const entries = readEntries(input);
  const result = {};

  for (const [rawKey, rawValue] of entries) {
    const parsedKey = keySchema.parse(rawKey);
    // Bug: checks raw parsedKey before JS property-key coercion!
    if (parsedKey === '__proto__') {
      throw new ValidationError('Unsafe property key "__proto__"', ['__proto__']);
    }
    const parsedValue = valueSchema.parse(rawValue);
    result[parsedKey] = parsedValue;
  }

  return result;
}

export function compileRecord(keySchema, valueSchema) {
  return function fastParseRecord(input) {
    const entries = readEntries(input);
    const result = {};

    for (let i = 0; i < entries.length; i += 1) {
      const [rawKey, rawValue] = entries[i];
      // Bug: checks rawKey before running keySchema (which may transform or return an object).
      if (rawKey === '__proto__') {
        throw new ValidationError('Unsafe property key "__proto__"', ['__proto__']);
      }
      const parsedKey = keySchema.parse(rawKey);
      const parsedValue = valueSchema.parse(rawValue);
      result[parsedKey] = parsedValue;
    }

    return result;
  };
}
