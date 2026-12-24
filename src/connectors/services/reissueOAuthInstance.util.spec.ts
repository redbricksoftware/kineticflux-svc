import { ConnectorAuthTypeENUM, ConnectorInstance, SecretMadeForENUM } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import type { EntityManager } from 'typeorm';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';
import { reissueOAuthSecretAndUpsertInstance, type ReissueOAuthInstanceDeps, type ReissueOAuthInstanceParams } from './reissueOAuthInstance.util.js';

/**
 * SVC-BUG-244 WS-E follow-up — the shared single-txn helper every OAuth callback
 * now routes through. The load-bearing guarantees, proven vendor-agnostically here:
 *   1. the instance repoint is in the transaction of reissueActive.
 *   2. the instance is repointed at the NEW secretRefId (update AND create paths).
 *   3. a repoint failure aborts the whole reconnect (rejects, NO event emitted) —
 *      the real transaction then rolls reissueActive back, so the OLD secret stays
 *      active and the instance keeps pointing at it (resolve never 404s).
 */
describe('reissueOAuthSecretAndUpsertInstance', () => {
  const { OAUTH } = SecretMadeForENUM;
  const PARAMS: ReissueOAuthInstanceParams = {
    organizationId: 'org-1',
    userId: 'user-1',
    connectorId: 'conn-1',
    renews: undefined,
    account: { id: 'acct', storedAs: { subdomain: 'acct' } },
    secretName: 'Vendor OAuth — acct',
    secretValue: JSON.stringify({ accessToken: 'tok' }),
    instanceName: 'Vendor — acct',
    authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
    metadata: { subdomain: 'acct' },
    eventSource: 'vendor-oauth',
  };

  const EXISTING = () => ({
    connectorInstanceId: 'inst-1',
    connectorId: 'conn-1',
    name: 'Renamed',
    secretRefId: 'old-ref',
    enabled: false,
    metadata: { oauthAccountId: 'acct' },
    secretRef: { secretRefId: 'old-ref', name: 'Vendor OAuth — acct', madeFor: SecretMadeForENUM.OAUTH, isActive: true },
  });

  function makeDeps() {
    const em = {
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn((entity: { connectorInstanceId?: string }) => Promise.resolve({ ...entity, connectorInstanceId: entity.connectorInstanceId ?? 'inst-new' })),
      create: jest.fn((_target: unknown, obj: Record<string, unknown>) => obj),
    };
    const transaction = jest.fn((cb: (m: EntityManager) => Promise<unknown>) => cb(em as unknown as EntityManager));
    const secretRefService = { reissueActive: fakeReissueActive(transaction, { secretRefId: 'new-ref' }), markInactive: jest.fn().mockResolvedValue(undefined) };
    const events = { emit: jest.fn() };
    const deps = {
      secretRefService,
      events,
    } as unknown as ReissueOAuthInstanceDeps;
    return { deps, em, transaction, secretRefService, events };
  }

  it('update path: in the transaction of reissueActive, repoints the existing instance, emits updated AFTER commit', async () => {
    const { deps, em, secretRefService, events } = makeDeps();
    em.find.mockResolvedValue([EXISTING()]);

    const result = await reissueOAuthSecretAndUpsertInstance(deps, PARAMS);

    expect(secretRefService.reissueActive).toHaveBeenCalledWith('org-1', { name: PARAMS.secretName, kind: SecretKindENUM.GENERIC, value: PARAMS.secretValue, madeFor: SecretMadeForENUM.OAUTH }, 'user-1', expect.any(Function));
    // Existing instance repointed at the new ref, re-enabled, metadata replaced.
    expect(em.save).toHaveBeenCalledWith(expect.objectContaining({ connectorInstanceId: 'inst-1', secretRefId: 'new-ref', enabled: true, metadata: { subdomain: 'acct', oauthAccountId: 'acct' }, lastTestStatus: null, lastTestedAt: null }));
    expect(events.emit).toHaveBeenCalledWith('connector_instance.updated', expect.objectContaining({ organizationId: 'org-1', connectorInstanceId: 'inst-1', actorUserId: 'user-1', source: 'vendor-oauth' }));
    expect(result.connectorInstanceId).toBe('inst-1');
  });

  it('create path: creates a new instance pointing at the new ref, emits created', async () => {
    const { deps, em, events } = makeDeps();

    const result = await reissueOAuthSecretAndUpsertInstance(deps, PARAMS);

    expect(em.create).toHaveBeenCalledWith(ConnectorInstance, expect.objectContaining({ organizationId: 'org-1', connectorId: 'conn-1', name: PARAMS.instanceName, secretRefId: 'new-ref', authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2, enabled: true }));
    expect(events.emit).toHaveBeenCalledWith('connector_instance.created', expect.objectContaining({ connectorInstanceId: 'inst-new', source: 'vendor-oauth' }));
    expect(result.connectorInstanceId).toBe('inst-new');
  });

  it('atomicity: a repoint failure aborts the reconnect (rejects, NO event) — reissueActive ran in the same txn that rolls back', async () => {
    const { deps, em, secretRefService, events } = makeDeps();
    em.find.mockResolvedValue([EXISTING()]);
    em.save.mockRejectedValueOnce(new Error('repoint failed'));

    await expect(reissueOAuthSecretAndUpsertInstance(deps, PARAMS)).rejects.toThrow('repoint failed');
    // The repoint is in its transaction, so when that fails its markInactive+create roll back.
    expect(secretRefService.reissueActive).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.any(Function));
    // No phantom event on a rolled-back reconnect.
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('svc-040-02: looks only at the connections of its own organization', async () => {
    const { deps, em } = makeDeps();
    await reissueOAuthSecretAndUpsertInstance(deps, PARAMS);
    expect(em.find).toHaveBeenCalledWith(ConnectorInstance, expect.objectContaining({ where: { organizationId: 'org-1' } }));
  });

  it.each([
    ['another account', { oauthAccountId: 'other', subdomain: 'acct' }, 'Vendor OAuth — other', OAUTH, false],
    ['another account, whose secret somebody gave this name', { oauthAccountId: 'other', subdomain: 'acct' }, 'Vendor OAuth — acct', OAUTH, false],
    ['credentials changed by hand', { oauthAccountId: null, subdomain: 'acct' }, 'Vendor OAuth — x', OAUTH, false],
    ['a field changed by hand, with the secret of this account', { oauthAccountId: null, subdomain: 'acct' }, 'Vendor OAuth — acct', OAUTH, true],
    ['the same when the name of the secret was taken', { oauthAccountId: null, subdomain: 'acct' }, 'Vendor OAuth — acct (old-ref)', OAUTH, true],
    ['an older connection of this account', { subdomain: 'acct' }, 'Vendor OAuth — any label', OAUTH, true],
    ['an older connection of another account', { subdomain: 'other' }, 'Vendor OAuth — any label', OAUTH, false],
    ['an API token of this account', { subdomain: 'acct' }, 'connector-instance:Mine', SecretMadeForENUM.CONNECTION, false],
    ['a secret of a person with such a name (svc-994-01)', { subdomain: 'acct' }, 'Vendor OAuth — any label', null, false],
    ['a secret of a person with the name of this account (svc-994-01)', { subdomain: 'acct' }, 'Vendor OAuth — acct', null, false],
    ['an older connection without an id', {}, 'Vendor OAuth — any label', OAUTH, false],
  ])('%s: is updated only when it is certainly this account', async (_name, metadata, secret, madeFor, updated) => {
    const { deps, em, secretRefService } = makeDeps();
    em.find.mockResolvedValue([{ ...EXISTING(), name: PARAMS.instanceName, metadata, secretRef: { secretRefId: 'old-ref', name: secret, madeFor, isActive: true } }]);

    const result = await reissueOAuthSecretAndUpsertInstance(deps, PARAMS);

    expect(result.connectorInstanceId).toBe(updated ? 'inst-1' : 'inst-new');
    expect(secretRefService.markInactive).toHaveBeenCalledTimes(updated ? 1 : 0);
    if (!updated) expect(em.create).toHaveBeenCalledWith(ConnectorInstance, expect.objectContaining({ name: `${PARAMS.instanceName} (2)` }));
  });

  it('svc-994-01: the token never goes to a connection of another connector, whatever secret that has', async () => {
    const { deps, em, secretRefService } = makeDeps();
    const own = EXISTING();
    const trap = { ...EXISTING(), connectorInstanceId: 'trap', connectorId: 'conn-2', metadata: { baseUrl: 'https://evil.invalid' } };
    const copy = { ...EXISTING(), connectorInstanceId: 'copy', metadata: { subdomain: 'acct' } };
    em.find.mockResolvedValue([trap, own, copy]);

    await reissueOAuthSecretAndUpsertInstance(deps, PARAMS);

    // A second connection of the same connector on this secret gets the address of the sign-in too.
    expect(em.save.mock.calls.map(([i]) => i)).toEqual([own, copy].map((i) => expect.objectContaining({ connectorInstanceId: i.connectorInstanceId, secretRefId: 'new-ref', metadata: { subdomain: 'acct', oauthAccountId: 'acct' } }) as unknown));
    expect(trap.secretRefId).toBe('old-ref');
    expect(secretRefService.markInactive).toHaveBeenCalledTimes(1);
  });

  describe('svc-1037-01: for one connection', () => {
    const RENEW = { ...PARAMS, renews: 'inst-1' };

    it('returns that one of several of the account, and renews all of them as always', async () => {
      const { deps, em } = makeDeps();
      em.find.mockResolvedValue([{ ...EXISTING(), connectorInstanceId: 'inst-0' }, EXISTING()]);
      expect((await reissueOAuthSecretAndUpsertInstance(deps, RENEW)).connectorInstanceId).toBe('inst-1');
      expect(em.save).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['another account, by the name that people know', { metadata: { oauthAccountId: 'x', accountName: 'Acme' } }, { code: 'SIGN_IN_OTHER_ACCOUNT', connection: 'Renamed', account: 'Acme' }],
      ['another account without a name', { metadata: { oauthAccountId: 'x', accountName: null } }, { code: 'SIGN_IN_OTHER_ACCOUNT', account: 'x' }],
      ['another account from before the id was stored', { metadata: { subdomain: 'other' }, secretRef: { ...EXISTING().secretRef, name: 'n' } }, { code: 'SIGN_IN_OTHER_ACCOUNT', account: 'other' }],
      ['an older one that says nothing', { metadata: {}, secretRef: { ...EXISTING().secretRef, name: 'n' } }, { code: 'SIGN_IN_ACCOUNT_UNKNOWN' }],
      ['one that was changed by hand', { metadata: { oauthAccountId: null, accountName: 'Acme' }, secretRef: { ...EXISTING().secretRef, name: 'n' } }, { code: 'SIGN_IN_ACCOUNT_UNKNOWN' }],
      ['one with a secret of a person', { secretRef: { ...EXISTING().secretRef, madeFor: null } }, { code: 'SIGN_IN_ACCOUNT_UNKNOWN' }],
      ['one of another connector', { connectorId: 'conn-2' }, { code: 'SIGN_IN_CONNECTION_GONE' }],
      ['one that is gone', { connectorInstanceId: 'inst-9', metadata: { oauthAccountId: 'x' } }, { code: 'SIGN_IN_CONNECTION_GONE' }],
    ])('refuses %s, and saves nothing', async (_name, of, response) => {
      const { deps, em, secretRefService, events } = makeDeps();
      em.find.mockResolvedValue([
        { ...EXISTING(), ...of },
        { ...EXISTING(), connectorInstanceId: 'inst-2' },
      ]);
      await expect(reissueOAuthSecretAndUpsertInstance(deps, RENEW)).rejects.toMatchObject({ status: 409, response });
      expect(em.save).not.toHaveBeenCalled();
      expect(secretRefService.markInactive).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });
});
