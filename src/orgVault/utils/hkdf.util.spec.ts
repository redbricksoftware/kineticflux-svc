import { deriveKDerived } from './hkdf.util.js';

describe('deriveKDerived', () => {
  const orgToken = 'SomeOrgToken123';
  const orgId = 'org-abc-123';

  it('returns a 32-byte Buffer', () => {
    const result = deriveKDerived(orgToken, orgId);
    expect(result).toBeInstanceOf(Buffer);
    expect(result.length).toBe(32);
  });

  it('domain separation: same orgToken + different organizationIds → different K_derived bytes', () => {
    const a = deriveKDerived(orgToken, 'org-aaa');
    const b = deriveKDerived(orgToken, 'org-bbb');
    expect(a.equals(b)).toBe(false);
  });

  it('is deterministic: same orgToken + same organizationId → same bytes', () => {
    const first = deriveKDerived(orgToken, orgId);
    const second = deriveKDerived(orgToken, orgId);
    expect(first.equals(second)).toBe(true);
  });

  it('empty orgToken: does not throw (validation is DTO layer concern)', () => {
    expect(() => deriveKDerived('', orgId)).not.toThrow();
    const result = deriveKDerived('', orgId);
    expect(result).toBeInstanceOf(Buffer);
    expect(result.length).toBe(32);
  });
});
