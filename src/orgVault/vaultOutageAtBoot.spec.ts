import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import { OrganizationVault, OrgVaultStatusENUM } from '@kineticflux/shared-dto';
import { SecretStore } from '../secretRefs/services/secretStore.js';
import { VaultClient } from '../secretRefs/services/vault.client.js';
import { AppRoleTokenProvider } from '../secretRefs/services/vaultTokenProvider.js';
import { OrgVaultReconcilerService } from './services/orgVaultReconciler.service.js';
import { VaultPolicyProvisionerService } from './services/vaultPolicyProvisioner.service.js';

/**
 * svc-078-01. Production logs in to Vault with AppRole, so during an outage the
 * first thing that fails at boot is that login, not the request itself. Both
 * boot hooks with the real client and the real token provider.
 */
describe('svc starts while Vault is out (AppRole)', () => {
  let dir: string;
  let server: Server;
  let baseUrl: string;
  /** The status of every answer. */
  let answer = 503;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    dir = await mkdtemp(join(tmpdir(), 'kf-approle-'));
    await writeFile(join(dir, 'secret-id'), 'not-a-real-secret-id');
    server = createServer((_req, res) => res.writeHead(answer).end('{}'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    if (server.listening) await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  async function boot(): Promise<void> {
    const tokenProvider = new AppRoleTokenProvider({ baseUrl, roleId: 'role', secretIdFile: join(dir, 'secret-id') });
    const vaults = { find: () => Promise.resolve([{ orgVaultId: 'v', organizationId: 'o', transitKeyName: 'org-kek-o', status: OrgVaultStatusENUM.ACTIVE }]), update: jest.fn() };
    const module = await Test.createTestingModule({
      providers: [
        VaultPolicyProvisionerService,
        OrgVaultReconcilerService,
        { provide: SecretStore, useValue: new VaultClient({ baseUrl, tokenProvider, recordAccess: () => Promise.resolve() }) },
        { provide: getRepositoryToken(OrganizationVault), useValue: vaults },
        { provide: getRepositoryToken(OrganizationVault, 'read'), useValue: vaults },
      ],
    }).compile();
    const app = module.createNestApplication();
    try {
      await app.init();
      // An outage says nothing about which keys exist.
      expect(vaults.update).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await tokenProvider.stop();
    }
  }

  it('Vault answers the login with 503 (sealed)', async () => {
    answer = 503;
    await expect(boot()).resolves.toBeUndefined();
  });

  it('Vault refuses the login: that is a wrong configuration, and stops the start', async () => {
    answer = 400;
    await expect(boot()).rejects.toThrow();
  });

  it('nothing listens there', async () => {
    await new Promise((r) => server.close(r));
    await expect(boot()).resolves.toBeUndefined();
  });
});
