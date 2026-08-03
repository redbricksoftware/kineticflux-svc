import { isSecretFieldType } from '@kineticflux/shared-dto/connectors/credential-classification.util';
import type { CredentialFieldType } from '@kineticflux/shared-dto/connectors/credential-schema.dto';
import { isVaultField } from './vaultField.util.js';

/**
 * DTO-SEC-001: `isVaultField` used to hardcode its own copy of the secret-type
 * list instead of delegating to shared-dto's `isSecretFieldType` — a second
 * list that could silently drift, routing a new secret field type to
 * cleartext `connector_instances.metadata`. Now that `isVaultField` delegates,
 * there is no second list left to drift; this test still pins the CONTRACT
 * (every `CredentialFieldType` must agree with the canonical classifier) so a
 * future regression that reintroduces a svc-local list would be caught
 * immediately, even without anyone adding a new secret field type first.
 */
describe('isVaultField (DTO-SEC-001)', () => {
  const ALL_FIELD_TYPES: CredentialFieldType[] = ['text', 'password', 'url', 'pem', 'file', 'select', 'number'];

  it('agrees with shared-dto isSecretFieldType for every known field type', () => {
    for (const type of ALL_FIELD_TYPES) {
      expect(isVaultField({ type })).toBe(isSecretFieldType(type));
    }
  });

  it('classifies password/file/pem as vault fields', () => {
    expect(isVaultField({ type: 'password' })).toBe(true);
    expect(isVaultField({ type: 'file' })).toBe(true);
    expect(isVaultField({ type: 'pem' })).toBe(true);
  });

  it('classifies text/url/select/number as non-vault fields', () => {
    expect(isVaultField({ type: 'text' })).toBe(false);
    expect(isVaultField({ type: 'url' })).toBe(false);
    expect(isVaultField({ type: 'select' })).toBe(false);
    expect(isVaultField({ type: 'number' })).toBe(false);
  });

  it('returns false for an undefined field', () => {
    expect(isVaultField(undefined)).toBe(false);
  });
});
