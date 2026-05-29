import { BadRequestException } from '@nestjs/common';
import { ParseComponentIdPipe } from './parse-component-id.pipe.js';

describe('ParseComponentIdPipe', () => {
  const pipe = new ParseComponentIdPipe();

  it('accepts a typical manifest id', () => {
    expect(pipe.transform('HaltComponent')).toBe('HaltComponent');
    expect(pipe.transform('connector.adp.workers.list')).toBe('connector.adp.workers.list');
  });

  it('trims surrounding whitespace before validation', () => {
    expect(pipe.transform('  HaltComponent  ')).toBe('HaltComponent');
  });

  it('rejects empty string', () => {
    expect(() => pipe.transform('')).toThrow(BadRequestException);
    expect(() => pipe.transform('   ')).toThrow(BadRequestException);
  });

  it('rejects oversized ids (>200 chars)', () => {
    expect(() => pipe.transform('A'.repeat(201))).toThrow(BadRequestException);
  });

  it('rejects ids with control characters or path separators', () => {
    expect(() => pipe.transform('foo/bar')).toThrow(BadRequestException);
    expect(() => pipe.transform('foo\\bar')).toThrow(BadRequestException);
    expect(() => pipe.transform('foo bar')).toThrow(BadRequestException);
    expect(() => pipe.transform('foo\nbar')).toThrow(BadRequestException);
  });
});
