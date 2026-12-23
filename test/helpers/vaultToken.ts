import type { OrgVaultService } from '../../src/orgVault/services/orgVault.service.js';

/** The same service, but the next tokens it makes are `token`. Nobody can choose one through the API (D80); a test often has to know it. */
export function withNewToken<T extends Pick<OrgVaultService, 'rotate'>>(vault: T, token: string): T {
  return Object.create(vault, { newOrgToken: { value: () => token } }) as T;
}
