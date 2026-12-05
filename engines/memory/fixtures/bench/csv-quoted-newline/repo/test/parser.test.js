import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseCsv } from '../index.js';

describe('CSV parser', () => {
  it('parses simple comma-separated rows', () => {
    assert.deepEqual(parseCsv('name,city\nAda,London\nGrace,New York'), [
      ['name', 'city'],
      ['Ada', 'London'],
      ['Grace', 'New York'],
    ]);
  });

  it('keeps commas inside quoted cells', () => {
    assert.deepEqual(parseCsv('name,note\n"Smith, Jane",ok'), [
      ['name', 'note'],
      ['Smith, Jane', 'ok'],
    ]);
  });

  it('unescapes doubled quotes inside quoted cells', () => {
    assert.deepEqual(parseCsv('a,b\n"say ""hi""",ok'), [
      ['a', 'b'],
      ['say "hi"', 'ok'],
    ]);
  });

  it('handles CRLF row endings outside quotes', () => {
    assert.deepEqual(parseCsv('a,b\r\n1,2\r\n'), [
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('ignores a single trailing newline', () => {
    assert.deepEqual(parseCsv('a,b\n1,2\n'), [
      ['a', 'b'],
      ['1', '2'],
    ]);
  });
});
