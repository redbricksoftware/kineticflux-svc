import type { CreateSecretRefDTO, SecretRef } from '@kineticflux/shared-dto';
import type { EntityManager } from 'typeorm';
import type { NewSecrets } from '../../src/secretRefs/services/secretRef.service.js';

/** Stands in for SecretRefService inserting one secret. Usually a jest.fn(). */
type Insert = (organizationId: string, dto: CreateSecretRefDTO, actorUserId: string) => Promise<{ secretRefId: string }>;
/** Specs type the manager of their transaction in many ways. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Transaction = (work: (em: any) => Promise<unknown>) => Promise<unknown>;

/** What such a transaction gets, when everything it requires can be had at once. */
export function fakeNewSecrets(insert: Insert, wanted: Record<string, CreateSecretRefDTO> = {}, organizationId = '', actorUserId = ''): NewSecrets {
  const known = { ...wanted };
  return {
    require: (more) => void Object.assign(known, { ...more, ...known }),
    create: async (key) => {
      const dto = known[key];
      if (!dto) throw new Error(`secret "${key}" was not required before it was created`);
      return { ref: (await insert(organizationId, dto, actorUserId)) as SecretRef, value: dto.value };
    },
  };
}

/** SecretRefService.transactionWithNewSecrets in the `transaction` of a spec. */
export function fakeTransactionWithNewSecrets(transaction: Transaction, insert: Insert) {
  return jest.fn((organizationId: string, wanted: Record<string, CreateSecretRefDTO>, actorUserId: string, body: (em: EntityManager, secrets: NewSecrets) => Promise<unknown>) =>
    transaction((em: EntityManager) => body(em, fakeNewSecrets(insert, wanted, organizationId, actorUserId))),
  );
}

/** SecretRefService.reissueActive in the `transaction` of a spec. */
export function fakeReissueActive(transaction: Transaction, ref: object) {
  return jest.fn((_organizationId: string, _dto: CreateSecretRefDTO, _actorUserId: string, inTransaction: (em: EntityManager, secret: SecretRef) => Promise<unknown>) => transaction((em: EntityManager) => inTransaction(em, ref as SecretRef)));
}
