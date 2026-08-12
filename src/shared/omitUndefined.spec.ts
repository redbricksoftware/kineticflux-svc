import { plainToInstance } from 'class-transformer';
import { WebhookTriggerConfigDTO } from '@kineticflux/shared-dto';
import { omitUndefined } from './omitUndefined.js';

describe('omitUndefined', () => {
  it('drops own keys valued undefined and keeps everything else', () => {
    const out = omitUndefined({ a: 1, b: undefined, c: 'x' });
    expect(Object.keys(out).sort()).toEqual(['a', 'c']);
  });

  it('keeps null and every falsy-but-supplied value', () => {
    // undefined means "not sent"; null / 0 / '' / false are all things a client
    // deliberately sent, and several of them are meaningful clears.
    const out = omitUndefined({ n: null, zero: 0, empty: '', no: false, nan: NaN, gone: undefined });
    expect(out).toEqual({ n: null, zero: 0, empty: '', no: false, nan: NaN });
    expect(out).toHaveProperty('n', null);
  });

  it('is shallow — a nested object passes through by reference, undefineds and all', () => {
    const nested = { keep: 1, inner: undefined };
    const out = omitUndefined({ nested });
    expect(out.nested).toBe(nested);
    expect(Object.keys(out.nested!)).toContain('inner');
  });

  it('returns a fresh object and does not mutate the source', () => {
    const source = { a: 1, b: undefined };
    const out = omitUndefined(source);
    expect(out).not.toBe(source);
    expect(Object.keys(source)).toContain('b');
  });

  it('makes a spread of a ValidationPipe DTO behave as a patch instead of a replace', () => {
    // The case the helper exists for, end to end. `plainToInstance` is exactly
    // what Nest's global ValidationPipe runs, and shared-dto's ES2022 target
    // means the DTO's class fields are DEFINED — so all nine declared keys are
    // own keys on an instance built from a one-field body.
    const dto = plainToInstance(WebhookTriggerConfigDTO, { eventTypes: ['message'] });
    expect(Object.keys(dto).length).toBeGreaterThan(1);
    expect(dto).toHaveProperty('signatureStrategy', undefined);

    const stored = { signatureStrategy: 'HMAC_SHA256', vendor: 'slack', eventTypes: ['app_mention'] };

    // Raw spread: the pre-fix behaviour, kept here as the executable statement
    // of what goes wrong (JSON.stringify is how the wipe reaches the jsonb —
    // it drops the undefined-valued keys entirely).
    expect(JSON.parse(JSON.stringify({ ...stored, ...dto }))).toEqual({ eventTypes: ['message'] });

    // Stripped: a real patch.
    expect(JSON.parse(JSON.stringify({ ...stored, ...omitUndefined(dto) }))).toEqual({
      signatureStrategy: 'HMAC_SHA256',
      vendor: 'slack',
      eventTypes: ['message'],
    });
  });
});
