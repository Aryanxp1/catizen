import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseCsv } from '../index.js';

describe('quoted newline regression', () => {
  it('keeps an embedded LF inside a quoted cell in a single row', () => {
    assert.deepEqual(parseCsv('id,note\n1,"hello\nworld"\n2,ok'), [
      ['id', 'note'],
      ['1', 'hello\nworld'],
      ['2', 'ok'],
    ]);
  });

  it('keeps an embedded CRLF inside a quoted cell in a single row', () => {
    assert.deepEqual(parseCsv('id,note\r\n1,"hello\r\nworld"\r\n2,ok'), [
      ['id', 'note'],
      ['1', 'hello\r\nworld'],
      ['2', 'ok'],
    ]);
  });

  it('handles escaped quotes inside a multi-line quoted cell', () => {
    assert.deepEqual(parseCsv('id,note\n1,"say ""hello\nworld"""\n2,ok'), [
      ['id', 'note'],
      ['1', 'say "hello\nworld"'],
      ['2', 'ok'],
    ]);
  });

  it('still parses ordinary CSV without embedded newlines', () => {
    assert.deepEqual(parseCsv('name,note\r\n"Smith, Jane","a ""quote"""\r\n'), [
      ['name', 'note'],
      ['Smith, Jane', 'a "quote"'],
    ]);
  });
});
