import { Repository } from 'typeorm';
import { ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

/**
 * Dependencies every OAuth callback service already injects. The transaction is
 * opened on `instanceWrite.manager` (the ConnectorInstance repo's EntityManager),
 * so NO extra DataSource injection is needed — the SecretRef repos and the
 * ConnectorInstance repo share the default writer connection, so the em threaded
 * into `reissueActive` and the instance repoint below commit together.
 */
export interface ReissueOAuthInstanceDeps {
  secretRefService: SecretRefService;
  instanceWrite: Repository<ConnectorInstance>;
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

/**
 * Which account to connect when the token sees several and the vendor does not say which one
 * the user chose: one that has no connection yet, otherwise the one that was connected longest
 * ago. So each account can be reached by connecting again (svc-915-04).
 *
 * `storedAs` is the metadata key that already held the id before {@link OAUTH_ACCOUNT_ID_KEY}.
 */
export async function chooseAccount<T>(instanceWrite: Repository<ConnectorInstance>, where: { organizationId: string; connectorId: string }, candidates: [T, ...T[]], idOf: (candidate: T) => string, storedAs: string): Promise<T> {
  if (candidates.length === 1) return candidates[0];
  const instances = await instanceWrite.find({ where, relations: { secretRef: true } });
  const connectedAt = new Map<unknown, number>();
  for (const { metadata, secretRef } of instances) {
    connectedAt.set(metadata?.[OAUTH_ACCOUNT_ID_KEY] ?? metadata?.[storedAs], secretRef?.standardFields.createdDate?.getTime() ?? 0);
  }
  const since = (candidate: T): number => connectedAt.get(idOf(candidate)) ?? -1;
  return candidates.reduce((best, candidate) => (since(candidate) < since(best) ? candidate : best));
}

function isOfAccount(instance: ConnectorInstance, { account, secretName }: ReissueOAuthInstanceParams): boolean {
  const stored = instance.metadata ?? {};
  if (stored[OAUTH_ACCOUNT_ID_KEY] !== undefined) return stored[OAUTH_ACCOUNT_ID_KEY] === account.id;
  // Made before the id was stored. Its other metadata counts only while it still has a secret of the OAuth callback.
  if (!account.storedAs || !instance.secretRef?.name.startsWith(secretName.slice(0, secretName.indexOf(' — ') + 3))) return false;
  return Object.entries(account.storedAs).every(([key, value]) => stored[key] === value);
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
 * reconnect self-heals). Threading one em through `reissueActive` + the instance
 * upsert makes the whole reconnect atomic: a repoint failure rolls the reissue back,
 * leaving the OLD secret active and the instance still pointing at it (resolve keeps
 * working). Mirrors slackOauth's fully-single-txn template. Vault KV writes stay
 * external (a rollback orphans only a harmless KV entry, never the live secret).
 *
 * The connection to update is the one of the same account at the vendor, whatever the
 * user calls it now (svc-040-02). Names do not identify an account: two workspaces can
 * have the same name. A connection whose account is not known is left alone, and the
 * account gets a new connection. Everything else on the secret of this account moves to
 * the new one too, also instances of another connector, because the old secret stops
 * working for each of them.
 *
 * The `connector_instance.created/updated` event is emitted AFTER commit so a
 * rolled-back reconnect never emits a phantom event.
 */
export async function reissueOAuthSecretAndUpsertInstance(deps: ReissueOAuthInstanceDeps, params: ReissueOAuthInstanceParams): Promise<ConnectorInstance> {
  const { organizationId, connectorId, userId } = params;
  const { instances, created, newSecretRefId } = await deps.instanceWrite.manager.transaction(async (em): Promise<{ instances: ConnectorInstance[]; created: boolean; newSecretRefId: string }> => {
    const secret = await deps.secretRefService.reissueActive(organizationId, { name: params.secretName, kind: SecretKindENUM.GENERIC, value: params.secretValue }, userId, em);
    const secretRefId = secret.secretRefId;

    // reissueActive holds the lock on the reconnects of this organization, so this list is current.
    const all = await em.find(ConnectorInstance, { where: { organizationId }, relations: { secretRef: true }, order: { connectorInstanceId: 'ASC' } });
    const ofAccount = all.filter((i) => i.connectorId === connectorId && isOfAccount(i, params));
    const retired = new Set(ofAccount.flatMap((i) => i.secretRefId ?? []));
    const onSecret = all.filter((i) => i.secretRefId && (retired.has(i.secretRefId) || i.secretRef?.name === params.secretName));
    const own = all.filter((i) => i.connectorId === connectorId && (ofAccount.includes(i) || onSecret.includes(i)));
    const stillActive = new Set(ofAccount.flatMap((i) => (i.secretRef?.isActive ? i.secretRef.secretRefId : [])));
    const metadata = { ...params.metadata, [OAUTH_ACCOUNT_ID_KEY]: params.account.id };

    // The loaded `secretRef` is replaced along with its id: TypeORM saves the object, not the id, when they differ.
    const saved: ConnectorInstance[] = [];
    for (const instance of own) {
      Object.assign(instance, { secretRef: secret, secretRefId, authType: params.authType, enabled: true, metadata });
      saved.push(await em.save(instance));
    }
    const isNew = own.length === 0;
    if (isNew) {
      saved.push(await em.save(em.create(ConnectorInstance, { organizationId, connectorId, name: freeName(params.instanceName, all), secretRefId, authType: params.authType, enabled: true, metadata })));
    }
    for (const instance of onSecret.filter((i) => i.connectorId !== connectorId)) {
      Object.assign(instance, { secretRef: secret, secretRefId });
      saved.push(await em.save(instance));
    }
    // The name can have changed with the label of the account; reissueActive retired only its own name.
    for (const oldRefId of stillActive) await deps.secretRefService.markInactive(em, organizationId, oldRefId, userId);
    return { instances: saved, created: isNew, newSecretRefId: secretRefId };
  });

  // secretrefser-1-3: reissueActive ran on the em path, so it DEFERRED its
  // secretref.created emission to the transaction owner (us). Emit it AFTER commit,
  // alongside the connector_instance.* event, so a rolled-back reconnect fires
  // NEITHER a phantom secretref.created nor a phantom connector_instance event.
  // `emit` (not sendMessage) matches this util's existing dispatch convention and
  // is behaviourally identical for the @OnEvent('secretref.created') consumer —
  // both funnel through EventEmitter2.emit('secretref.created', …).
  deps.events.emit('secretref.created', { secretRefId: newSecretRefId, organizationId });

  instances.forEach((instance, i) => {
    deps.events.emit(created && i === 0 ? 'connector_instance.created' : 'connector_instance.updated', {
      organizationId,
      connectorInstanceId: instance.connectorInstanceId,
      actorUserId: userId,
      source: params.eventSource,
    });
  });

  return instances[0];
}
