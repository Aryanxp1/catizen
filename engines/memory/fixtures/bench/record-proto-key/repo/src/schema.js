import { ValidationError } from './errors.js';

function makeSchema(parseFn) {
  return {
    parse: parseFn,
    transform(fn) {
      return makeSchema((input) => fn(parseFn(input)));
    },
  };
}

export const s = {
  string() {
    return makeSchema((val) => {
      if (typeof val !== 'string') {
        throw new ValidationError('Expected string');
      }
      return val;
    });
  },
  number() {
    return makeSchema((val) => {
      if (typeof val !== 'number' || Number.isNaN(val)) {
        throw new ValidationError('Expected number');
      }
      return val;
    });
  },
  boolean() {
    return makeSchema((val) => {
      if (typeof val !== 'boolean') {
        throw new ValidationError('Expected boolean');
      }
      return val;
    });
  },
  any() {
    return makeSchema((val) => val);
  },
};
