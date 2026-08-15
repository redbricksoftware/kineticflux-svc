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

export interface ReissueOAuthInstanceParams {
  organizationId: string;
  userId: string;
  connectorId: string;
  /** Deterministic secret name for the (org, vendor-identity) slot — reissueActive retires the prior active ref. */
  secretName: string;
  /** JSON-stringified vault payload (access/refresh tokens, etc.). */
  secretValue: string;
  /** Deterministic instance name for the (org, connector) slot — upserted in place. */
  instanceName: string;
  authType: ConnectorAuthTypeENUM;
  metadata: Record<string, unknown>;
  /** Non-secret source tag for the connector_instance.created/updated event. */
  eventSource: string;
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
 * The `connector_instance.created/updated` event is emitted AFTER commit so a
 * rolled-back reconnect never emits a phantom event.
 */
export async function reissueOAuthSecretAndUpsertInstance(deps: ReissueOAuthInstanceDeps, params: ReissueOAuthInstanceParams): Promise<ConnectorInstance> {
  const { instance, wasExisting, newSecretRefId } = await deps.instanceWrite.manager.transaction(async (em): Promise<{ instance: ConnectorInstance; wasExisting: boolean; newSecretRefId: string }> => {
    const secret = await deps.secretRefService.reissueActive(params.organizationId, { name: params.secretName, kind: SecretKindENUM.GENERIC, value: params.secretValue }, params.userId, em);

    const existing = await em.findOne(ConnectorInstance, {
      where: { organizationId: params.organizationId, connectorId: params.connectorId, name: params.instanceName },
    });
    if (existing) {
      existing.secretRefId = secret.secretRefId;
      existing.enabled = true;
      existing.metadata = params.metadata;
      return { instance: await em.save(existing), wasExisting: true, newSecretRefId: secret.secretRefId };
    }

    const created = em.create(ConnectorInstance, {
      organizationId: params.organizationId,
      connectorId: params.connectorId,
      name: params.instanceName,
      secretRefId: secret.secretRefId,
      authType: params.authType,
      enabled: true,
      metadata: params.metadata,
    });
    return { instance: await em.save(created), wasExisting: false, newSecretRefId: secret.secretRefId };
  });

  // secretrefser-1-3: reissueActive ran on the em path, so it DEFERRED its
  // secretref.created emission to the transaction owner (us). Emit it AFTER commit,
  // alongside the connector_instance.* event, so a rolled-back reconnect fires
  // NEITHER a phantom secretref.created nor a phantom connector_instance event.
  // `emit` (not sendMessage) matches this util's existing dispatch convention and
  // is behaviourally identical for the @OnEvent('secretref.created') consumer —
  // both funnel through EventEmitter2.emit('secretref.created', …).
  deps.events.emit('secretref.created', { secretRefId: newSecretRefId, organizationId: params.organizationId });

  deps.events.emit(wasExisting ? 'connector_instance.updated' : 'connector_instance.created', {
    organizationId: params.organizationId,
    connectorInstanceId: instance.connectorInstanceId,
    actorUserId: params.userId,
    source: params.eventSource,
  });

  return instance;
}
