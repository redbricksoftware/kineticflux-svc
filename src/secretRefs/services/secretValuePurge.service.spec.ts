import type { DataSource } from 'typeorm';
import { SecretValuePurgeService } from './secretValuePurge.service.js';
import type { SecretAccessLogService } from './secretAccessLog.service.js';
import { VaultClient, VaultOperationError, VaultUnavailableException } from './vault.client.js';

/** The SQL is covered by keyLifecycle.int-spec.ts. */
describe('SecretValuePurgeService', () => {
  const due = Array.from({ length: 8 }, (_, i) => ({ organizationId: 'org', vaultPath: `path-${i}` }));

  function setUp(failure?: Error) {
    const kvDeleteMetadata = jest.fn((path: string) => (failure && path !== 'path-7' ? Promise.reject(failure) : Promise.resolve()));
    const em = { query: (sql: string) => Promise.resolve(sql.includes('FOR UPDATE') ? [{}] : []), insert: () => Promise.resolve() };
    const query = jest.fn((_sql: string, _params?: unknown[]) => Promise.resolve(due));
    const dataSource = { query, transaction: (work: (m: typeof em) => Promise<unknown>) => work(em) };
    return { kvDeleteMetadata, query, service: new SecretValuePurgeService(dataSource as unknown as DataSource, { kvDeleteMetadata } as unknown as VaultClient, { record: jest.fn() } as unknown as SecretAccessLogService) };
  }

  it('values that cannot be destroyed do not hold up the others (svc-925-04)', async () => {
    const { kvDeleteMetadata, service } = setUp(new VaultOperationError('Vault DELETE failed (403)', 403));
    await service.sweep();
    expect(kvDeleteMetadata).toHaveBeenCalledTimes(8);
  });

  it('stops at once when Vault is down', async () => {
    const { kvDeleteMetadata, service } = setUp(new VaultUnavailableException('Vault is down', 0));
    await service.sweep();
    expect(kvDeleteMetadata).toHaveBeenCalledTimes(1);
  });

  it('abandon lists the paths again, and does not hide the error of its caller when that fails (svc-925-06)', async () => {
    const { query, service } = setUp();
    await service.abandon('org', []);
    expect(query).not.toHaveBeenCalled();
    await service.abandon('org', ['a', 'b']);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO "secret_value_purges"'), ['org', ['a', 'b']]);
    query.mockRejectedValueOnce(new Error('Postgres is down'));
    await expect(service.abandon('org', ['a'])).resolves.toBeUndefined();
  });
});
