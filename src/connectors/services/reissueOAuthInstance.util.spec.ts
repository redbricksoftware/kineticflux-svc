import { ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import type { Repository } from 'typeorm';
import { reissueOAuthSecretAndUpsertInstance, type ReissueOAuthInstanceDeps, type ReissueOAuthInstanceParams } from './reissueOAuthInstance.util.js';

/**
 * SVC-BUG-244 WS-E follow-up — the shared single-txn helper every OAuth callback
 * now routes through. The load-bearing guarantees, proven vendor-agnostically here:
 *   1. reissueActive is threaded the SAME em as the instance repoint (one txn).
 *   2. the instance is repointed at the NEW secretRefId (update AND create paths).
 *   3. a repoint failure aborts the whole reconnect (rejects, NO event emitted) —
 *      the real transaction then rolls reissueActive back, so the OLD secret stays
 *      active and the instance keeps pointing at it (resolve never 404s).
 */
describe('reissueOAuthSecretAndUpsertInstance', () => {
  const PARAMS: ReissueOAuthInstanceParams = {
    organizationId: 'org-1',
    userId: 'user-1',
    connectorId: 'conn-1',
    secretName: 'Vendor OAuth — acct',
    secretValue: JSON.stringify({ accessToken: 'tok' }),
    instanceName: 'Vendor — acct',
    authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
    metadata: { subdomain: 'acct' },
    eventSource: 'vendor-oauth',
  };

  function makeDeps() {
    const em = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      save: jest.fn((entity: { connectorInstanceId?: string }) => Promise.resolve({ ...entity, connectorInstanceId: entity.connectorInstanceId ?? 'inst-new' })),
      create: jest.fn((_target: unknown, obj: Record<string, unknown>) => obj),
    };
    const transaction = jest.fn((cb: (m: typeof em) => Promise<unknown>) => cb(em));
    const secretRefService = { reissueActive: jest.fn().mockResolvedValue({ secretRefId: 'new-ref' }) };
    const events = { emit: jest.fn() };
    const deps = {
      secretRefService,
      instanceWrite: { manager: { transaction } } as unknown as Repository<ConnectorInstance>,
      events,
    } as unknown as ReissueOAuthInstanceDeps;
    return { deps, em, transaction, secretRefService, events };
  }

  it('update path: threads the em into reissueActive, repoints the existing instance, emits updated AFTER commit', async () => {
    const { deps, em, secretRefService, events } = makeDeps();
    em.findOne.mockResolvedValue({ connectorInstanceId: 'inst-1', secretRefId: 'old-ref', enabled: false, metadata: {} });

    const result = await reissueOAuthSecretAndUpsertInstance(deps, PARAMS);

    // reissueActive got the SAME em as the repoint (one transaction).
    expect(secretRefService.reissueActive).toHaveBeenCalledWith('org-1', { name: PARAMS.secretName, kind: SecretKindENUM.GENERIC, value: PARAMS.secretValue }, 'user-1', em);
    // Existing instance repointed at the new ref, re-enabled, metadata replaced.
    expect(em.save).toHaveBeenCalledWith(expect.objectContaining({ connectorInstanceId: 'inst-1', secretRefId: 'new-ref', enabled: true, metadata: { subdomain: 'acct' } }));
    // secretrefser-1-3: reissueActive deferred secretref.created to us; we emit it
    // post-commit with the new ref id (a rolled-back reconnect would fire neither).
    expect(events.emit).toHaveBeenCalledWith('secretref.created', { secretRefId: 'new-ref', organizationId: 'org-1' });
    expect(events.emit).toHaveBeenCalledWith('connector_instance.updated', expect.objectContaining({ organizationId: 'org-1', connectorInstanceId: 'inst-1', actorUserId: 'user-1', source: 'vendor-oauth' }));
    expect(result.connectorInstanceId).toBe('inst-1');
  });

  it('create path: creates a new instance pointing at the new ref, emits created', async () => {
    const { deps, em, events } = makeDeps();
    em.findOne.mockResolvedValue(null);

    const result = await reissueOAuthSecretAndUpsertInstance(deps, PARAMS);

    expect(em.create).toHaveBeenCalledWith(ConnectorInstance, expect.objectContaining({ organizationId: 'org-1', connectorId: 'conn-1', name: PARAMS.instanceName, secretRefId: 'new-ref', authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2, enabled: true }));
    // secretrefser-1-3: the deferred secretref.created fires post-commit here too.
    expect(events.emit).toHaveBeenCalledWith('secretref.created', { secretRefId: 'new-ref', organizationId: 'org-1' });
    expect(events.emit).toHaveBeenCalledWith('connector_instance.created', expect.objectContaining({ connectorInstanceId: 'inst-new', source: 'vendor-oauth' }));
    expect(result.connectorInstanceId).toBe('inst-new');
  });

  it('atomicity: a repoint failure aborts the reconnect (rejects, NO event) — reissueActive ran in the same txn that rolls back', async () => {
    const { deps, em, secretRefService, events } = makeDeps();
    em.findOne.mockResolvedValue({ connectorInstanceId: 'inst-1', secretRefId: 'old-ref', enabled: false, metadata: {} });
    em.save.mockRejectedValueOnce(new Error('repoint failed'));

    await expect(reissueOAuthSecretAndUpsertInstance(deps, PARAMS)).rejects.toThrow('repoint failed');
    // reissueActive ran WITH the em, so the failed repoint rolls its markInactive+create back.
    expect(secretRefService.reissueActive).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), em);
    // No phantom event on a rolled-back reconnect — neither secretref.created nor
    // connector_instance.* (both emitted post-commit, secretrefser-1-3): the
    // deferred emits live AFTER the (rejected) transaction, so nothing fires.
    expect(events.emit).not.toHaveBeenCalled();
  });
});
