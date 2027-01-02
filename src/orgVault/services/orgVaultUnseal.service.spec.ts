import { randomBytes } from 'node:crypto';
import type { Repository } from 'typeorm';
import { type OrganizationVault, OrgVaultStatusENUM, type SecretAccessLog } from '@kineticflux/shared-dto';
import type { SecretStore } from '../../secretRefs/services/secretStore.js';
import { buildCanary } from '../utils/canary.util.js';
import { KDerivedCacheService } from './kDerivedCache.service.js';
import { OrgVaultUnsealService } from './orgVaultUnseal.service.js';
import type { VaultHandoverService } from './vaultHandover.service.js';

const ORG = '01a2d753-7f12-70c5-b4cd-55953d7ba7ab';

describe('OrgVaultUnsealService when a key change ends meanwhile', () => {
  const [kOld, kNew] = [randomBytes(32), randomBytes(32)];
  const vaultAt = (kekVersion: number, pendingKekVersion: number | null, key: Buffer) =>
    ({
      organizationId: ORG,
      status: OrgVaultStatusENUM.ACTIVE,
      kekVersion,
      pendingKekVersion,
      autoUnsealEnabled: true,
      sealedKDerived: String(kekVersion),
      sealedKekVersion: kekVersion,
      sealTransitKeyName: 'seal',
      canaryCiphertext: buildCanary(key, 'canary'),
      canaryExpected: 'canary',
    }) as unknown as OrganizationVault;
  const during = vaultAt(1, 2, kOld);
  const after = vaultAt(2, null, kNew);

  function serviceWith(rows: Array<OrganizationVault | null>) {
    const findOne = jest.fn(() => Promise.resolve(rows.length > 1 ? rows.shift()! : rows[0]));
    // The record of a change is gone once it has ended.
    const pendingKey = jest.fn(() => Promise.resolve(undefined));
    const vault = { transitDecryptServiceToken: (_name: string, sealed: string) => Promise.resolve(Buffer.from(sealed === '2' ? kNew : kOld)) };
    const service = new OrgVaultUnsealService({ findOne } as unknown as Repository<OrganizationVault>, { save: () => Promise.resolve() } as unknown as Repository<SecretAccessLog>, vault as unknown as SecretStore, new KDerivedCacheService(), {
      pendingKey,
    } as unknown as VaultHandoverService);
    return { service, findOne, pendingKey };
  }

  it('gives everybody who waits the key that is the current one now, and not the answer of a locked vault', async () => {
    const { service, pendingKey } = serviceWith([during, after]);
    const [reader, writer] = await Promise.all([service.ensureUnsealed(ORG, 2), service.ensureUnsealed(ORG, 2)]);
    expect(pendingKey).toHaveBeenCalledTimes(1);
    expect(reader).toEqual(kNew);
    expect(writer).toEqual(kNew);
  });

  it('gives none of a version that has gone, and none when the vault was locked meanwhile', async () => {
    expect(await serviceWith([after]).service.ensureUnsealed(ORG, 1)).toBeUndefined();
    const locked = { ...after, status: OrgVaultStatusENUM.LOCKED } as OrganizationVault;
    expect(await serviceWith([during, locked]).service.ensureUnsealed(ORG, 2)).toBeUndefined();
  });

  it('does not go on reading a vault that stays as it is', async () => {
    const { service, findOne } = serviceWith([during]);
    expect(await service.ensureUnsealed(ORG, 2)).toBeUndefined();
    expect(findOne).toHaveBeenCalledTimes(2);
  });
});
