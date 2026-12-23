import { isVariableRef, resolveCredsRefs } from './resolve-creds-refs.js';

describe('isVariableRef', () => {
  it('accepts an exact { variableName: string } object', () => {
    expect(isVariableRef({ variableName: 'KF_VAR_abc' })).toBe(true);
  });
  it('rejects an object with extra keys (a real creds object that happens to carry variableName)', () => {
    expect(isVariableRef({ variableName: 'KF_VAR_abc', extra: 1 })).toBe(false);
  });
  it('rejects a non-string variableName', () => {
    expect(isVariableRef({ variableName: 42 })).toBe(false);
  });
  it('rejects primitives, null, and arrays', () => {
    expect(isVariableRef('KF_VAR_abc')).toBe(false);
    expect(isVariableRef(null)).toBe(false);
    expect(isVariableRef([{ variableName: 'x' }])).toBe(false);
  });
});

describe('resolveCredsRefs', () => {
  const resolver = {
    resolveByVariableName: jest.fn(async (_org: string, name: string) => {
      await Promise.resolve();
      return `plain:${name}`;
    }),
  };
  const ctx = { organizationId: 'org-1', maySendSecret: jest.fn(() => Promise.resolve(true)) };
  beforeEach(() => resolver.resolveByVariableName.mockClear());

  it('resolves ref values and passes non-ref values through unchanged', async () => {
    const out = await resolveCredsRefs(ctx, { clientId: { variableName: 'KF_VAR_id' }, tokenUrl: 'https://example.com/token', port: 22 }, resolver);
    expect(out).toEqual({ clientId: 'plain:KF_VAR_id', tokenUrl: 'https://example.com/token', port: 22 });
    expect(resolver.resolveByVariableName).toHaveBeenCalledTimes(1);
    expect(resolver.resolveByVariableName).toHaveBeenCalledWith('org-1', 'KF_VAR_id');
  });

  it('returns an empty object for empty creds (no resolver calls)', async () => {
    const out = await resolveCredsRefs(ctx, {}, resolver);
    expect(out).toEqual({});
    expect(resolver.resolveByVariableName).not.toHaveBeenCalled();
  });

  it('propagates a resolver rejection (e.g. missing variable)', async () => {
    resolver.resolveByVariableName.mockRejectedValueOnce(new Error('not found'));
    await expect(resolveCredsRefs(ctx, { a: { variableName: 'KF_VAR_missing' } }, resolver)).rejects.toThrow('not found');
  });

  it('refuses a value that somebody else stored while it was read (svc-1003-01)', async () => {
    const maySendSecret = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(resolveCredsRefs({ organizationId: 'org-1', maySendSecret }, { a: { variableName: 'KF_VAR_mine' } }, resolver)).rejects.toMatchObject({ status: 403 });
  });

  it.each([
    ['may not', { organizationId: 'org-1', maySendSecret: () => Promise.resolve(false) }],
    ['is not known to be allowed to', { organizationId: 'org-1' }],
  ])('refuses a secret that the person %s use, before it is read (svc-994-01)', async (_, asked) => {
    await expect(resolveCredsRefs(asked, { a: { variableName: 'KF_VAR_theirs' } }, resolver)).rejects.toMatchObject({ status: 403, response: { code: 'SECRET_MANAGE_REQUIRED' } });
    expect(resolver.resolveByVariableName).not.toHaveBeenCalled();
  });
});
