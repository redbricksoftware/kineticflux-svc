import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { OrganizationVault, OrgVaultStatusENUM } from '@kineticflux/shared-dto';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { OrgVaultReconcilerService } from './orgVaultReconciler.service.js';

interface VaultRow {
  orgVaultId: string;
  organizationId: string;
  transitKeyName: string;
  status: OrgVaultStatusENUM;
}

describe('OrgVaultReconcilerService', () => {
  let svc: OrgVaultReconcilerService;
  let read: { find: jest.Mock<Promise<VaultRow[]>, [{ where: { status: unknown } }]> };
  let write: { update: jest.Mock<Promise<{ affected: number }>, [{ orgVaultId?: string }, Record<string, unknown>]> };
  let vaultClient: { transitListKeys: jest.Mock };

  beforeEach(async () => {
    read = { find: jest.fn<Promise<VaultRow[]>, [{ where: { status: unknown } }]>() };
    const update = jest.fn<Promise<{ affected: number }>, [{ orgVaultId?: string }, Record<string, unknown>]>();
    update.mockResolvedValue({ affected: 0 });
    write = { update };
    vaultClient = { transitListKeys: jest.fn() };
    const mod: TestingModule = await Test.createTestingModule({
      providers: [OrgVaultReconcilerService, { provide: getRepositoryToken(OrganizationVault), useValue: write }, { provide: getRepositoryToken(OrganizationVault, 'read'), useValue: read }, { provide: VaultClient, useValue: vaultClient }],
    }).compile();
    svc = mod.get(OrgVaultReconcilerService);
  });

  function row(overrides: Partial<VaultRow> = {}): VaultRow {
    return {
      orgVaultId: 'vault-1',
      organizationId: 'org-1',
      transitKeyName: 'org-kek-org-1',
      status: OrgVaultStatusENUM.ACTIVE,
      ...overrides,
    };
  }

  it('skips Vault round-trip when there are zero ACTIVE/LOCKED rows', async () => {
    read.find.mockResolvedValue([]);
    const result = await svc.reconcile();
    expect(result).toEqual({ scanned: 0, stranded: 0 });
    expect(vaultClient.transitListKeys).not.toHaveBeenCalled();
    expect(write.update).not.toHaveBeenCalled();
  });

  it('marks rows STRANDED when their transit key is missing from Vault', async () => {
    read.find.mockResolvedValue([
      row({ orgVaultId: 'v-1', organizationId: 'org-1', transitKeyName: 'org-kek-org-1' }),
      row({ orgVaultId: 'v-2', organizationId: 'org-2', transitKeyName: 'org-kek-org-2', status: OrgVaultStatusENUM.LOCKED }),
      row({ orgVaultId: 'v-3', organizationId: 'org-3', transitKeyName: 'org-kek-org-3' }),
    ]);
    vaultClient.transitListKeys.mockResolvedValue(['org-kek-org-1']);

    const result = await svc.reconcile();

    expect(result).toEqual({ scanned: 3, stranded: 2 });
    expect(write.update).toHaveBeenCalledTimes(1);
    const [where, patch] = write.update.mock.calls[0];
    expect(where.orgVaultId).toBeDefined();
    expect(patch).toEqual({ status: OrgVaultStatusENUM.STRANDED });
  });

  it('leaves rows alone when every transit key is present', async () => {
    read.find.mockResolvedValue([row({ orgVaultId: 'v-1', transitKeyName: 'org-kek-org-1' }), row({ orgVaultId: 'v-2', transitKeyName: 'org-kek-org-2', status: OrgVaultStatusENUM.LOCKED })]);
    vaultClient.transitListKeys.mockResolvedValue(['org-kek-org-1', 'org-kek-org-2', 'unrelated-key']);

    const result = await svc.reconcile();

    expect(result).toEqual({ scanned: 2, stranded: 0 });
    expect(write.update).not.toHaveBeenCalled();
  });

  it('treats an empty Transit mount (Vault returns []) as "every row is stranded"', async () => {
    // This is the canonical post-`docker volume rm vault-data` state: Vault
    // has zero keys, but Postgres has every row from before the wipe.
    read.find.mockResolvedValue([row({ orgVaultId: 'v-1', transitKeyName: 'org-kek-org-1' }), row({ orgVaultId: 'v-2', transitKeyName: 'org-kek-org-2' })]);
    vaultClient.transitListKeys.mockResolvedValue([]);

    const result = await svc.reconcile();

    expect(result).toEqual({ scanned: 2, stranded: 2 });
  });

  it('does not query UNINITIALIZED or already-STRANDED rows', async () => {
    // The read repo's WHERE filter is asserted by inspecting the find() call.
    read.find.mockResolvedValue([]);
    await svc.reconcile();

    const [findOpts] = read.find.mock.calls[0];
    const statusFilter = findOpts.where.status;
    // typeorm In(...) wraps the array as { _type: 'in', _value: [...] }
    expect(JSON.stringify(statusFilter)).toContain('ACTIVE');
    expect(JSON.stringify(statusFilter)).toContain('LOCKED');
    expect(JSON.stringify(statusFilter)).not.toContain('UNINITIALIZED');
    expect(JSON.stringify(statusFilter)).not.toContain('STRANDED');
  });

  it('crashes svc boot if the Transit LIST call fails — parity with VaultPolicyProvisioner', async () => {
    read.find.mockResolvedValue([row()]);
    vaultClient.transitListKeys.mockRejectedValue(new Error('Vault transitListKeys failed (503)'));

    await expect(svc.onApplicationBootstrap()).rejects.toThrow(/transitListKeys.*503/);
  });

  it('onApplicationBootstrap is a thin wrapper around reconcile() — happy path', async () => {
    read.find.mockResolvedValue([row()]);
    vaultClient.transitListKeys.mockResolvedValue(['org-kek-org-1']);

    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(write.update).not.toHaveBeenCalled();
  });
});
