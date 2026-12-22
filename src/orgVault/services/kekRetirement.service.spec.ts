import type { DataSource } from 'typeorm';
import { VaultClient, VaultOperationError, VaultUnavailableException } from '../../secretRefs/services/vault.client.js';
import { KekRetirementService } from './kekRetirement.service.js';

/** The SQL is covered by keyLifecycle.int-spec.ts. */
describe('KekRetirementService.sweep (svc-925-04)', () => {
  const orgs = Array.from({ length: 8 }, (_, i) => `org-${i}`);

  function setUp(failure: Error) {
    const vault = { transitReadMinDecryptionVersion: jest.fn((key: string) => (key === 'key-org-7' ? Promise.resolve(1) : Promise.reject(failure))), transitConfigKey: jest.fn().mockResolvedValue(undefined) };
    const em = {
      query: (sql: string, [organizationId]: string[]) => Promise.resolve(sql.includes('FOR UPDATE') ? [{ kekVersion: 2 }] : sql.includes('"transitKeyName"') ? [{ transitKeyName: `key-${organizationId}`, kekVersion: 2 }] : []),
    };
    const query = jest.fn((_sql: string) => Promise.resolve(orgs.map((organizationId) => ({ organizationId }))));
    const dataSource = { query, transaction: (work: (m: typeof em) => Promise<unknown>) => work(em) };
    return { vault, query, service: new KekRetirementService(dataSource as unknown as DataSource, vault as unknown as VaultClient) };
  }

  it('organizations that fail do not hold up the others', async () => {
    const { vault, service } = setUp(new VaultOperationError('Vault transitReadLatestVersion failed (404)', 404, 'other'));
    await service.sweep();
    expect(vault.transitConfigKey).toHaveBeenCalledWith('key-org-7', { minDecryptionVersion: 2 });
  });

  it('stops at once when Vault is down', async () => {
    const { vault, service } = setUp(new VaultUnavailableException('Vault is down', 0));
    await service.sweep();
    expect(vault.transitReadMinDecryptionVersion).toHaveBeenCalledTimes(1);
  });

  it('leaves out STRANDED vaults, whose key is gone', async () => {
    const { query, service } = setUp(new Error('-'));
    await service.sweep();
    expect(query.mock.calls[0][0]).toContain(`v."status" <> 'STRANDED'`);
  });
});
