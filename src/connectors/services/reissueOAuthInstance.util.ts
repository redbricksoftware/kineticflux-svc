import type { Repository } from 'typeorm';
import { ConnectorAuthTypeENUM, ConnectorInstance, SecretMadeForENUM } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { numberedName, SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SignInAgainRefusedException } from './signInAgainRefused.exception.js';

/** Dependencies every OAuth callback service already injects. */
export interface ReissueOAuthInstanceDeps {
  secretRefService: SecretRefService;
  events: KFEventEmitterV2;
}

/** Metadata key with the vendor's own id of the account. `null` when the credentials were changed by hand, so the account is unknown. */
export const OAUTH_ACCOUNT_ID_KEY = 'oauthAccountId';

export interface OAuthAccount {
  /** The vendor's own id, never a name, an email address or anything else that can change or be shared. */
  id: string;
  /** Metadata that already held the id before {@link OAUTH_ACCOUNT_ID_KEY} was stored, if there was any. */
  storedAs?: Record<string, string>;
}

export interface ReissueOAuthInstanceParams {
  organizationId: string;
  userId: string;
  connectorId: string;
  /** The connection that the user signs in again for (`connectorInstanceId` of the state). Undefined: whichever has the account. */
  renews: string | undefined;
  /** Which account at the vendor the user signed in to. */
  account: OAuthAccount;
  /** Must end with the account id, so that two accounts never share a secret. */
  secretName: string;
  /** JSON-stringified vault payload (access/refresh tokens, etc.). */
  secretValue: string;
  /** Name for a new instance; gets a number when it is taken. An existing instance is found by its account and keeps its name. */
  instanceName: string;
  authType: ConnectorAuthTypeENUM;
  metadata: Record<string, unknown>;
  /** Non-secret source tag for the connector_instance.created/updated event. */
  eventSource: string;
}

export type ChooseAccountFor = Pick<ReissueOAuthInstanceParams, 'organizationId' | 'connectorId' | 'renews'>;

/**
 * Which account to connect when the token sees several and the vendor does not say which one
 * the user chose: one that has no connection yet, otherwise the one that was connected longest
 * ago. So each account can be reached by connecting again (svc-915-04).
 *
 * To renew one connection it is the account of that one. When none of them is, the first will do:
 * {@link reissueOAuthSecretAndUpsertInstance} refuses it (svc-1037-01).
 *
 * `storedAs` is the metadata key that already held the id before {@link OAUTH_ACCOUNT_ID_KEY},
 * `secretNameOf` the `secretName` that the account will get.
 */
export async function chooseAccount<T>(
  instanceWrite: Repository<ConnectorInstance>,
  { organizationId, connectorId, renews }: ChooseAccountFor,
  candidates: [T, ...T[]],
  idOf: (candidate: T) => string,
  storedAs: string,
  secretNameOf: (accountId: string) => string,
): Promise<T> {
  if (candidates.length === 1) return candidates[0];
  const instances = await instanceWrite.find({ where: { organizationId, connectorId }, relations: { secretRef: true } });
  if (renews !== undefined) {
    const target = instances.find((i) => i.connectorInstanceId === renews);
    const isItsAccount = (id: string): boolean => target !== undefined && isOfAccount(target, { account: { id, storedAs: { [storedAs]: id } }, secretName: secretNameOf(id) });
    return candidates.find((candidate) => isItsAccount(idOf(candidate))) ?? candidates[0];
  }
  const connectedAt = new Map<unknown, number>();
  for (const { metadata, secretRef } of instances) {
    connectedAt.set(metadata?.[OAUTH_ACCOUNT_ID_KEY] ?? metadata?.[storedAs], secretRef?.standardFields.createdDate?.getTime() ?? 0);
  }
  const since = (candidate: T): number => connectedAt.get(idOf(candidate)) ?? -1;
  return candidates.reduce((best, candidate) => (since(candidate) < since(best) ? candidate : best));
}

/**
 * Whether a connection of this connector is one of the account. Only one whose secret an
 * OAuth sign-in made can be: anybody can give a secret of their own such a name, or write
 * such metadata beside it (svc-994-01).
 */
function isOfAccount({ metadata, secretRef }: ConnectorInstance, { account, secretName }: Pick<ReissueOAuthInstanceParams, 'account' | 'secretName'>): boolean {
  if (secretRef?.madeFor !== SecretMadeForENUM.OAUTH) return false;
  const stored = metadata ?? {};
  const id = stored[OAUTH_ACCOUNT_ID_KEY];
  if (typeof id === 'string') return id === account.id;
  // A field was changed by hand, but it still has the secret of this account.
  if (secretRef.name === secretName || secretRef.name === numberedName(secretName, secretRef.secretRefId)) return true;
  // Made before the id was stored.
  return id === undefined && account.storedAs !== undefined && Object.entries(account.storedAs).every(([key, value]) => stored[key] === value);
}

/** Metadata in which a vendor's sign-in stores what people call the account. */
const ACCOUNT_NAMES = ['siteName', 'tenantName', 'googleAccountEmail', 'workspaceName', 'accountName', 'merchantName', 'advertisableName', 'username', 'shop', 'subdomain'];

/** Why the sign-in cannot renew this connection, which is not one of its account. */
function refusalOf(target: ConnectorInstance | undefined, { storedAs = {} }: OAuthAccount): SignInAgainRefusedException {
  if (!target) return new SignInAgainRefusedException('SIGN_IN_CONNECTION_GONE');
  const metadata = target.metadata ?? {};
  const id = metadata[OAUTH_ACCOUNT_ID_KEY];
  const known = [...ACCOUNT_NAMES.map((key) => metadata[key]), id, ...(id === undefined ? Object.keys(storedAs).map((key) => metadata[key]) : [])];
  const account = known.find((name) => typeof name === 'string' && name !== '') as string | undefined;
  if (target.secretRef?.madeFor !== SecretMadeForENUM.OAUTH || id === null || account === undefined) return new SignInAgainRefusedException('SIGN_IN_ACCOUNT_UNKNOWN');
  return new SignInAgainRefusedException('SIGN_IN_OTHER_ACCOUNT', { connection: target.name, account });
}

function freeName(name: string, instances: ConnectorInstance[]): string {
  const taken = new Set(instances.map((i) => i.name));
  let free = name;
  for (let n = 2; taken.has(free); n += 1) free = `${name} (${n})`;
  return free;
}

/**
 * SVC-BUG-244 WS-E follow-up: reissue the OAuth SecretRef AND repoint the
 * ConnectorInstance at the new secretRefId in ONE transaction.
 *
 * WS-E made `reissueActive` atomic (markInactive(old)+create(new) in one txn), but
 * every vendor callback then did the instance repoint (`instanceWrite.save`) OUTSIDE
 * that txn — so a repoint failure AFTER the reissue commit left the instance
 * transiently pointing at the now-inactive OLD secret (resolve 404s until the next
 * reconnect self-heals). The instance upsert in the transaction of `reissueActive`
 * makes the whole reconnect atomic: a repoint failure rolls the reissue back,
 * leaving the OLD secret active and the instance still pointing at it (resolve keeps
 * working). Mirrors slackOauth's fully-single-txn template. Vault KV writes stay
 * external, before the transaction (a value whose secret never commits is swept).
 *
 * The connection to update is the one of the same account at the vendor, whatever the
 * user calls it now (svc-040-02). Names do not identify an account: two workspaces can
 * have the same name. A connection whose account is not known is left alone, and the
 * account gets a new connection.
 *
 * The new token goes to nothing else, whatever the old secret was linked to (svc-994-01):
 * a connection of another connector would send it to an address that nobody signed in to.
 * Those of the account get the address of this sign-in along with it.
 *
 * When the user signs in again for one connection (`renews`), it must be one of the account; the others of
 * the account are renewed along with it as always. If not, all is rolled back and
 * {@link SignInAgainRefusedException} says why (svc-1037-01).
 *
 * The `connector_instance.created/updated` event is emitted AFTER commit so a
 * rolled-back reconnect never emits a phantom event.
 */
export async function reissueOAuthSecretAndUpsertInstance(deps: ReissueOAuthInstanceDeps, params: ReissueOAuthInstanceParams): Promise<ConnectorInstance> {
  const { organizationId, connectorId, userId } = params;
  const newSecret = { name: params.secretName, kind: SecretKindENUM.GENERIC, value: params.secretValue, madeFor: SecretMadeForENUM.OAUTH };
  const { instances, created } = await deps.secretRefService.reissueActive(organizationId, newSecret, userId, async (em, secret): Promise<{ instances: ConnectorInstance[]; created: boolean }> => {
    const secretRefId = secret.secretRefId;

    // Nobody may change a connection between this read and the save, which writes only what differs from the
    // read: the new token would join the address that somebody else entered (svc-994-01). After the secrets, as
    // ConnectorInstanceService.update. A lock on a read with relations would leave these as they were before it.
    await em.find(ConnectorInstance, { select: { connectorInstanceId: true }, where: { organizationId }, order: { connectorInstanceId: 'ASC' }, lock: { mode: 'pessimistic_write' } });
    const all = await em.find(ConnectorInstance, { where: { organizationId }, relations: { secretRef: true }, order: { connectorInstanceId: 'ASC' } });
    const own = all.filter((i) => i.connectorId === connectorId && isOfAccount(i, params));
    if (params.renews !== undefined && !own.some((i) => i.connectorInstanceId === params.renews)) {
      const target = all.find((i) => i.connectorInstanceId === params.renews && i.connectorId === connectorId);
      throw refusalOf(target, params.account);
    }
    const stillActive = new Set(own.flatMap((i) => (i.secretRef?.isActive ? i.secretRef.secretRefId : [])));
    const metadata = { ...params.metadata, [OAUTH_ACCOUNT_ID_KEY]: params.account.id };

    // The loaded `secretRef` is replaced along with its id: TypeORM saves the object, not the id, when they differ.
    const saved: ConnectorInstance[] = [];
    for (const instance of own) {
      Object.assign(instance, { secretRef: secret, secretRefId, authType: params.authType, enabled: true, metadata, lastTestStatus: null, lastTestedAt: null });
      saved.push(await em.save(instance));
    }
    const isNew = own.length === 0;
    if (isNew) {
      saved.push(await em.save(em.create(ConnectorInstance, { organizationId, connectorId, name: freeName(params.instanceName, all), secretRefId, authType: params.authType, enabled: true, metadata })));
    }
    // The name can have changed with the label of the account; reissueActive retired only its own name.
    for (const oldRefId of stillActive) await deps.secretRefService.markInactive(em, organizationId, oldRefId, userId);
    return { instances: saved, created: isNew };
  });

  instances.forEach((instance, i) => {
    deps.events.emit(created && i === 0 ? 'connector_instance.created' : 'connector_instance.updated', {
      organizationId,
      connectorInstanceId: instance.connectorInstanceId,
      actorUserId: userId,
      source: params.eventSource,
    });
  });

  return instances.find((i) => i.connectorInstanceId === params.renews) ?? instances[0];
}
