import type { CredentialFieldDTO, CredentialFieldType, CredentialSchemaDTO } from '@kineticflux/shared-dto/connectors/credential-schema.dto';
import { collectRemovalErrors, isCredsFieldRemoval, isFieldEffectivelyRequired, matchesRequiredWhen, mergeCredsPatch, withoutUnchosenFields } from './credsRemoval.util.js';

const ALL_FIELD_TYPES: CredentialFieldType[] = ['text', 'password', 'url', 'pem', 'file', 'select', 'number'];

function field(overrides: Partial<CredentialFieldDTO> & Pick<CredentialFieldDTO, 'key'>): CredentialFieldDTO {
  return { displayName: overrides.key, type: 'text', required: false, ...overrides };
}

function schemaOf(...fields: CredentialFieldDTO[]): CredentialSchemaDTO {
  return { vendor: 'test-vendor', testable: false, fields };
}

describe('isCredsFieldRemoval', () => {
  it("treats '' and null as the removal sentinel", () => {
    expect(isCredsFieldRemoval('')).toBe(true);
    expect(isCredsFieldRemoval(null)).toBe(true);
  });

  it('treats undefined as absent, not as a removal', () => {
    // JSON cannot carry undefined, so its only source is a caller bug — the
    // type check in validateMetadataPatch must keep rejecting it.
    expect(isCredsFieldRemoval(undefined)).toBe(false);
  });

  it('treats falsy-but-real values as values', () => {
    // 0 is a legitimate stored value for a number field (redis `db`), and
    // 'false' is a legitimate `select` option value.
    expect(isCredsFieldRemoval(0)).toBe(false);
    expect(isCredsFieldRemoval(false)).toBe(false);
    expect(isCredsFieldRemoval('false')).toBe(false);
    expect(isCredsFieldRemoval(' ')).toBe(false);
  });
});

describe('matchesRequiredWhen', () => {
  it('matches a scalar target and an any-of array target', () => {
    expect(matchesRequiredWhen('password', 'password')).toBe(true);
    expect(matchesRequiredWhen('ssh_key', ['ssh_key', 'ssh_key_with_passphrase'])).toBe(true);
    expect(matchesRequiredWhen('password', ['ssh_key'])).toBe(false);
  });

  it('returns false for a non-string sibling value', () => {
    expect(matchesRequiredWhen(undefined, 'password')).toBe(false);
    expect(matchesRequiredWhen(22, '22')).toBe(false);
  });
});

describe('isFieldEffectivelyRequired', () => {
  it('uses the static flag when there is no requiredWhen descriptor', () => {
    expect(isFieldEffectivelyRequired(field({ key: 'host', required: true }), {})).toBe(true);
    expect(isFieldEffectivelyRequired(field({ key: 'port', required: false }), {})).toBe(false);
  });

  it('lets requiredWhen REPLACE the static flag in both directions', () => {
    const conditional = field({ key: 'privateKey', required: false, requiredWhen: { fieldKey: 'authMode', equals: 'ssh_key' } });
    expect(isFieldEffectivelyRequired(conditional, { authMode: 'ssh_key' })).toBe(true);
    expect(isFieldEffectivelyRequired(conditional, { authMode: 'password' })).toBe(false);

    // A `required: true` field carrying a descriptor is NOT unconditionally
    // required — the descriptor wins, matching validateCredsViaSchema.
    const both = field({ key: 'x', required: true, requiredWhen: { fieldKey: 'mode', equals: 'a' } });
    expect(isFieldEffectivelyRequired(both, { mode: 'b' })).toBe(false);
  });
});

describe('mergeCredsPatch', () => {
  it('deletes the key for a removal instead of storing an empty value', () => {
    // The whole point of the contract: the stored shape must go back to
    // "never set", because '' in a number slot throws at resolve time.
    expect(mergeCredsPatch({ host: 'h', port: 2222 }, { port: '' })).toEqual({ host: 'h' });
    expect(mergeCredsPatch({ host: 'h', db: 3 }, { db: null })).toEqual({ host: 'h' });
    expect(Object.prototype.hasOwnProperty.call(mergeCredsPatch({ port: 2222 }, { port: '' }), 'port')).toBe(false);
  });

  it('overlays non-removal values and leaves untouched keys alone', () => {
    expect(mergeCredsPatch({ host: 'old', port: 22 }, { host: 'new' })).toEqual({ host: 'new', port: 22 });
  });

  it('keeps 0 and false, which are values rather than removals', () => {
    expect(mergeCredsPatch({ db: 5 }, { db: 0 })).toEqual({ db: 0 });
    expect(mergeCredsPatch({ ssl: 'true' }, { ssl: 'false' })).toEqual({ ssl: 'false' });
  });

  it('does not mutate the base object', () => {
    const base = { host: 'h', port: 22 };
    mergeCredsPatch(base, { port: '' });
    expect(base).toEqual({ host: 'h', port: 22 });
  });

  it('clears an undeclared key too — a removal can only delete junk', () => {
    expect(mergeCredsPatch({ strayLeftover: 'x' }, { strayLeftover: '' })).toEqual({});
  });
});

describe('collectRemovalErrors', () => {
  it('allows clearing an optional field of ANY type', () => {
    // The per-type table the contract promises: every optional field is
    // clearable, not just the string-shaped ones.
    for (const type of ALL_FIELD_TYPES) {
      const schema = schemaOf(field({ key: 'target', type, required: false }));
      expect(collectRemovalErrors(schema, { target: 'stored' }, { target: '' })).toEqual([]);
      expect(collectRemovalErrors(schema, { target: 'stored' }, { target: null })).toEqual([]);
    }
  });

  it('rejects clearing a statically-required field of ANY type', () => {
    for (const type of ALL_FIELD_TYPES) {
      const schema = schemaOf(field({ key: 'target', type, required: true }));
      const errors = collectRemovalErrors(schema, { target: 'stored' }, { target: '' });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toEqual({ property: 'target', constraints: { required: "'target' is required and cannot be cleared" } });
    }
  });

  it('rejects clearing a conditionally-required field while its condition holds', () => {
    const schema = schemaOf(field({ key: 'authMode', type: 'select', required: true }), field({ key: 'clientId', required: false, requiredWhen: { fieldKey: 'authMode', equals: 'ccg' } }));
    expect(collectRemovalErrors(schema, { authMode: 'ccg', clientId: 'x' }, { clientId: '' })).toHaveLength(1);
  });

  it('allows clearing a conditionally-required field while its condition does NOT hold', () => {
    // A leftover value from a previous auth mode must be clearable — that is
    // the case the modal exposes once the discriminator has moved on.
    const schema = schemaOf(field({ key: 'authMode', type: 'select', required: true }), field({ key: 'clientId', required: false, requiredWhen: { fieldKey: 'authMode', equals: 'ccg' } }));
    expect(collectRemovalErrors(schema, { authMode: 'developerToken', clientId: 'stale' }, { clientId: '' })).toEqual([]);
  });

  it('evaluates required-ness against the POST-patch view', () => {
    const schema = schemaOf(field({ key: 'authMode', type: 'select', required: false }), field({ key: 'clientId', required: false, requiredWhen: { fieldKey: 'authMode', equals: 'ccg' } }));
    // Stored discriminator says "not required", the patch moves it to 'ccg' in
    // the same request — the clear must be rejected on the NEW value.
    expect(collectRemovalErrors(schema, { authMode: 'developerToken', clientId: 'x' }, { authMode: 'ccg', clientId: '' })).toHaveLength(1);
  });

  it('returns no rows for a patch that clears nothing', () => {
    const schema = schemaOf(field({ key: 'host', required: true }));
    expect(collectRemovalErrors(schema, { host: 'old' }, { host: 'new' })).toEqual([]);
  });

  it('stays silent about undeclared keys — the unknown-key gate owns those', () => {
    const schema = schemaOf(field({ key: 'host', required: true }));
    expect(collectRemovalErrors(schema, {}, { notAField: '' })).toEqual([]);
  });
});

describe('withoutUnchosenFields (runner-044-01)', () => {
  const of = (key: string, equals: string | string[]) => field({ key, requiredWhen: { fieldKey: 'mode', equals } });
  const schema = schemaOf(field({ key: 'mode' }), field({ key: 'host' }), of('token', 'token'), of('id', ['app', 'app2']), of('secret', ['app', 'app2']), of('phrase', 'app2'));
  const all = { mode: 'app', host: 'h', token: 't', id: 'i', secret: 's', phrase: 'p', other: 'x' };

  it('leaves out what only another way needs', () => {
    expect(withoutUnchosenFields(schema, all, {})).toEqual({ mode: 'app', host: 'h', id: 'i', secret: 's', other: 'x' });
    expect(withoutUnchosenFields(schema, { ...all, mode: 'app2' }, {})).toEqual({ mode: 'app2', host: 'h', id: 'i', secret: 's', phrase: 'p', other: 'x' });
    expect(withoutUnchosenFields(schema, all, {}, { mode: 'token' })).toEqual({ mode: 'app', host: 'h', token: 't', other: 'x' });
  });

  it('leaves out nothing while the chosen way is not complete, is unknown, or is not named', () => {
    for (const creds of [
      { ...all, secret: '' },
      { ...all, mode: 'new' },
      { ...all, mode: undefined },
    ])
      expect(withoutUnchosenFields(schema, creds, {})).toEqual(creds);
    expect(withoutUnchosenFields(null, all, {})).toEqual(all);
  });

  it('keeps what the caller sends now, unless the same request chooses another way', () => {
    expect(withoutUnchosenFields(schema, all, { token: 't' })).toMatchObject({ token: 't' });
    expect(withoutUnchosenFields(schema, all, { token: 't', mode: 'app' })).not.toHaveProperty('token');
  });
});
