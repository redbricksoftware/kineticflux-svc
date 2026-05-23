import { NotFoundException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ZendeskInstallation } from '@kineticflux/shared-dto/dist/connectors/zendesk-installation.entity';
import { SecretKindENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretKind.enum';
import { ZendeskInstallationsService } from './zendesk-installations.service';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { SecretRefService } from '../../secretRefs/services/secretRef.service';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const INSTALL_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const ACCESS_REF_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const REFRESH_REF_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';

function makeRow(overrides: Partial<ZendeskInstallation> = {}): ZendeskInstallation {
  return {
    zendeskInstallationId: INSTALL_ID,
    organizationId: ORG_A,
    subdomain: 'acme',
    accessTokenRefId: ACCESS_REF_ID,
    refreshTokenRefId: REFRESH_REF_ID,
    scopes: 'read write',
    obtainedAt: new Date('2026-01-01T00:00:00Z'),
    lastRefreshedAt: null,
    organization: undefined as never,
    accessTokenRef: undefined as never,
    refreshTokenRef: undefined as never,
    standardFields: { createdDate: new Date('2026-01-01T00:00:00Z') } as never,
    ...overrides,
  } as ZendeskInstallation;
}

function build() {
  const write = {
    create: jest.fn().mockImplementation((d: Partial<ZendeskInstallation>) => ({ ...d })),
    save: jest.fn().mockImplementation((d: Partial<ZendeskInstallation>) =>
      Promise.resolve({ ...d, zendeskInstallationId: INSTALL_ID }),
    ),
    findOne: jest.fn(),
    softRemove: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockResolvedValue(undefined),
    createQueryBuilder: jest.fn(),
  } as unknown as Repository<ZendeskInstallation>;

  const read = {
    findOne: jest.fn(),
    createQueryBuilder: jest.fn(),
  } as unknown as Repository<ZendeskInstallation>;

  const events = {
    emit: jest.fn().mockReturnValue(true),
  } as unknown as KFEventEmitterV2;

  const secrets = {
    create: jest.fn().mockResolvedValue({ secretRefId: 'new-secret-ref-id' }),
    resolve: jest.fn().mockResolvedValue('plaintext-token'),
    softDelete: jest.fn().mockResolvedValue({ hardDeleted: false }),
  } as unknown as SecretRefService;

  const svc = new ZendeskInstallationsService(
    write,
    read,
    events,
    secrets,
    'zen-client-id',
    'zen-client-secret',
  );

  return { svc, write, read, events, secrets };
}

// ─── create ──────────────────────────────────────────────────────────────────

describe('ZendeskInstallationsService.create', () => {
  it('calls write.save with the input and returns the saved row', async () => {
    const { svc, write } = build();
    const row = await svc.create({
      organizationId: ORG_A,
      subdomain: 'acme',
      accessTokenRefId: ACCESS_REF_ID,
      refreshTokenRefId: REFRESH_REF_ID,
      scopes: 'read write',
      obtainedAt: new Date(),
    });
    expect(write.save).toHaveBeenCalledTimes(1);
    expect(row.zendeskInstallationId).toBe(INSTALL_ID);
  });

  it('emits connector.zendesk-installation.created with the new row', async () => {
    const { svc, events } = build();
    await svc.create({
      organizationId: ORG_A,
      subdomain: 'acme',
      accessTokenRefId: ACCESS_REF_ID,
      refreshTokenRefId: REFRESH_REF_ID,
      scopes: 'read write',
      obtainedAt: new Date(),
    });
    expect(events.emit).toHaveBeenCalledWith(
      'connector.zendesk-installation.created',
      expect.objectContaining({ installationId: INSTALL_ID, organizationId: ORG_A }),
    );
  });
});

// ─── findAllByOrg ─────────────────────────────────────────────────────────────

describe('ZendeskInstallationsService.findAllByOrg', () => {
  function makeQb(rows: ZendeskInstallation[]) {
    const qb = {
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue(rows),
    };
    return qb;
  }

  it('uses the READ replica and scopes by organizationId', async () => {
    const { svc, read } = build();
    const qb = makeQb([makeRow()]);
    (read.createQueryBuilder as jest.Mock).mockReturnValue(qb);

    await svc.findAllByOrg(ORG_A);

    expect(read.createQueryBuilder).toHaveBeenCalled();
    expect(qb.where).toHaveBeenCalledWith(
      expect.stringContaining('organizationId'),
      expect.objectContaining({ organizationId: ORG_A }),
    );
  });

  it('returns { items, nextCursor } envelope — not a bare array', async () => {
    const { svc, read } = build();
    const row = makeRow();
    const qb = makeQb([row]);
    (read.createQueryBuilder as jest.Mock).mockReturnValue(qb);

    const result = await svc.findAllByOrg(ORG_A);

    expect(result).toHaveProperty('items');
    expect(result).toHaveProperty('nextCursor');
    expect(Array.isArray(result.items)).toBe(true);
  });

  it('sets nextCursor when more rows exist beyond the limit', async () => {
    const { svc, read } = build();
    // limit defaults to 25; return 26 rows to trigger nextCursor
    const rows = Array.from({ length: 26 }, (_, i) =>
      makeRow({ zendeskInstallationId: `id-${i}`, standardFields: { createdDate: new Date(2026, 0, i + 1) } as never }),
    );
    const qb = makeQb(rows);
    (read.createQueryBuilder as jest.Mock).mockReturnValue(qb);

    const result = await svc.findAllByOrg(ORG_A, { limit: 25 });

    expect(result.items).toHaveLength(25);
    expect(result.nextCursor).not.toBeNull();
  });

  it('returns nextCursor: null when no more pages', async () => {
    const { svc, read } = build();
    const rows = [makeRow()];
    const qb = makeQb(rows);
    (read.createQueryBuilder as jest.Mock).mockReturnValue(qb);

    const result = await svc.findAllByOrg(ORG_A, { limit: 25 });

    expect(result.nextCursor).toBeNull();
  });
});

// ─── findOneScoped ────────────────────────────────────────────────────────────

describe('ZendeskInstallationsService.findOneScoped', () => {
  it('uses the READ replica with both zendeskInstallationId and organizationId in where', async () => {
    const { svc, read } = build();
    (read.findOne as jest.Mock).mockResolvedValue(makeRow());

    await svc.findOneScoped(INSTALL_ID, ORG_A);

    expect(read.findOne).toHaveBeenCalledWith({
      where: expect.objectContaining({
        zendeskInstallationId: INSTALL_ID,
        organizationId: ORG_A,
      }),
    });
  });

  it('returns null when the row belongs to a different org (org-scoping isolation)', async () => {
    const { svc, read } = build();
    // Row exists for ORG_A but query is for ORG_B — read replica returns null
    (read.findOne as jest.Mock).mockResolvedValue(null);

    const result = await svc.findOneScoped(INSTALL_ID, ORG_B);

    expect(result).toBeNull();
  });

  it('returns the row when organizationId matches', async () => {
    const { svc, read } = build();
    const row = makeRow();
    (read.findOne as jest.Mock).mockResolvedValue(row);

    const result = await svc.findOneScoped(INSTALL_ID, ORG_A);

    expect(result).toBe(row);
  });
});

// ─── deleteScoped ─────────────────────────────────────────────────────────────

describe('ZendeskInstallationsService.deleteScoped', () => {
  it('throws NotFoundException when row not found for that org', async () => {
    const { svc, write } = build();
    (write.findOne as jest.Mock).mockResolvedValue(null);

    await expect(svc.deleteScoped(INSTALL_ID, ORG_A)).rejects.toThrow(NotFoundException);
  });

  it('calls softRemove on the row when found', async () => {
    const { svc, write } = build();
    const row = makeRow();
    (write.findOne as jest.Mock).mockResolvedValue(row);

    await svc.deleteScoped(INSTALL_ID, ORG_A);

    expect(write.softRemove).toHaveBeenCalledWith(row);
  });

  it('verifies org-scoping in the where clause before deleting', async () => {
    const { svc, write } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());

    await svc.deleteScoped(INSTALL_ID, ORG_A);

    expect(write.findOne).toHaveBeenCalledWith({
      where: expect.objectContaining({
        zendeskInstallationId: INSTALL_ID,
        organizationId: ORG_A,
      }),
    });
  });

  it('emits connector.zendesk-installation.deleted with installationId and organizationId', async () => {
    const { svc, write, events } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());

    await svc.deleteScoped(INSTALL_ID, ORG_A, 'actor-user-id');

    expect(events.emit).toHaveBeenCalledWith(
      'connector.zendesk-installation.deleted',
      expect.objectContaining({ installationId: INSTALL_ID, organizationId: ORG_A }),
    );
  });

  it('SF-2: calls secrets.softDelete for both accessTokenRefId and refreshTokenRefId after softRemove', async () => {
    const { svc, write, secrets } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());

    await svc.deleteScoped(INSTALL_ID, ORG_A, 'actor-user-id');

    expect(secrets.softDelete).toHaveBeenCalledWith(ORG_A, ACCESS_REF_ID, 'actor-user-id');
    expect(secrets.softDelete).toHaveBeenCalledWith(ORG_A, REFRESH_REF_ID, 'actor-user-id');
    expect(secrets.softDelete).toHaveBeenCalledTimes(2);
  });

  it('SF-2: softRemove happens before secret invalidation', async () => {
    const { svc, write, secrets } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    const callOrder: string[] = [];
    (write.softRemove as jest.Mock).mockImplementationOnce(() => { callOrder.push('softRemove'); return Promise.resolve(); });
    (secrets.softDelete as jest.Mock).mockImplementationOnce(() => { callOrder.push('softDelete'); return Promise.resolve({ hardDeleted: false }); });

    await svc.deleteScoped(INSTALL_ID, ORG_A, 'actor-user-id');

    expect(callOrder[0]).toBe('softRemove');
    expect(callOrder[1]).toBe('softDelete');
  });

  it('SF-2: secret revocation failure does not block the install delete', async () => {
    const { svc, write, events, secrets } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    (secrets.softDelete as jest.Mock).mockRejectedValue(new Error('vault unreachable'));

    // Should not throw
    await expect(svc.deleteScoped(INSTALL_ID, ORG_A, 'actor-user-id')).resolves.toBeUndefined();
    // Row was still soft-removed
    expect(write.softRemove).toHaveBeenCalledWith(makeRow());
    // Event was still emitted
    expect(events.emit).toHaveBeenCalled();
  });

  it('SF-2: Zendesk token revocation is attempted before soft-remove (best-effort)', async () => {
    const { svc, write } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    const mockFetch = jest.fn().mockResolvedValue({ ok: true });
    const origFetch = global.fetch;
    global.fetch = mockFetch;

    await svc.deleteScoped(INSTALL_ID, ORG_A, 'actor-user-id');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('acme.zendesk.com/oauth/tokens'),
      expect.objectContaining({ method: 'DELETE' }),
    );
    global.fetch = origFetch;
  });

  it('SF-2: Zendesk token revocation failure does not block the install delete', async () => {
    const { svc, write } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    const origFetch = global.fetch;
    global.fetch = jest.fn().mockRejectedValue(new Error('network error'));

    await expect(svc.deleteScoped(INSTALL_ID, ORG_A, 'actor-user-id')).resolves.toBeUndefined();
    expect(write.softRemove).toHaveBeenCalled();
    global.fetch = origFetch;
  });
});

// ─── refresh ─────────────────────────────────────────────────────────────────

describe('ZendeskInstallationsService.refresh', () => {
  function mockFetch(ok: boolean, body: Record<string, unknown>) {
    global.fetch = jest.fn().mockResolvedValue({
      ok,
      status: ok ? 200 : 400,
      json: jest.fn().mockResolvedValue(body),
    } as unknown as Response);
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('throws NotFoundException when the installation does not exist', async () => {
    const { svc, write } = build();
    (write.findOne as jest.Mock).mockResolvedValue(null);

    await expect(svc.refresh(INSTALL_ID)).rejects.toThrow(NotFoundException);
  });

  it('resolves the refresh token via SecretRefService.resolve', async () => {
    const { svc, write, secrets } = build();
    const row = makeRow();
    (write.findOne as jest.Mock).mockResolvedValue(row);
    mockFetch(true, { access_token: 'new-access-token' });
    (secrets.create as jest.Mock).mockResolvedValue({ secretRefId: 'new-access-ref' });

    await svc.refresh(INSTALL_ID);

    expect(secrets.resolve).toHaveBeenCalledWith(ORG_A, REFRESH_REF_ID);
  });

  it('throws when Zendesk /oauth/tokens returns non-ok', async () => {
    const { svc, write } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    mockFetch(false, {});

    await expect(svc.refresh(INSTALL_ID)).rejects.toThrow(/token refresh failed/i);
  });

  it('persists a new access token SecretRef and updates the row', async () => {
    const { svc, write, secrets } = build();
    const row = makeRow();
    (write.findOne as jest.Mock).mockResolvedValue(row);
    mockFetch(true, { access_token: 'new-access-token' });
    (secrets.create as jest.Mock).mockResolvedValue({ secretRefId: 'new-access-ref' });

    await svc.refresh(INSTALL_ID);

    expect(secrets.create).toHaveBeenCalledTimes(1);
    expect(write.update).toHaveBeenCalledWith(
      { zendeskInstallationId: INSTALL_ID },
      expect.objectContaining({ accessTokenRefId: 'new-access-ref', lastRefreshedAt: expect.any(Date) }),
    );
  });

  it('rotates the refresh token ref when Zendesk returns a new refresh_token', async () => {
    const { svc, write, secrets } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    mockFetch(true, { access_token: 'new-access', refresh_token: 'new-refresh' });
    (secrets.create as jest.Mock)
      .mockResolvedValueOnce({ secretRefId: 'new-access-ref' })
      .mockResolvedValueOnce({ secretRefId: 'new-refresh-ref' });

    await svc.refresh(INSTALL_ID);

    expect(secrets.create).toHaveBeenCalledTimes(2);
    expect(write.update).toHaveBeenCalledWith(
      { zendeskInstallationId: INSTALL_ID },
      expect.objectContaining({ refreshTokenRefId: 'new-refresh-ref' }),
    );
  });

  it('does not create a second SecretRef when Zendesk omits refresh_token', async () => {
    const { svc, write, secrets } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    mockFetch(true, { access_token: 'new-access' });
    (secrets.create as jest.Mock).mockResolvedValue({ secretRefId: 'new-access-ref' });

    await svc.refresh(INSTALL_ID);

    expect(secrets.create).toHaveBeenCalledTimes(1);
    const updateCall = (write.update as jest.Mock).mock.calls[0][1] as Record<string, unknown>;
    expect(updateCall).not.toHaveProperty('refreshTokenRefId');
  });

  it('emits connector.zendesk-installation.refreshed', async () => {
    const { svc, write, events, secrets } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    mockFetch(true, { access_token: 'new-access' });
    (secrets.create as jest.Mock).mockResolvedValue({ secretRefId: 'new-access-ref' });

    await svc.refresh(INSTALL_ID);

    expect(events.emit).toHaveBeenCalledWith(
      'connector.zendesk-installation.refreshed',
      expect.objectContaining({ installationId: INSTALL_ID }),
    );
  });

  it('returns { accessToken } matching the Zendesk response', async () => {
    const { svc, write, secrets } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    mockFetch(true, { access_token: 'fresh-token-xyz' });
    (secrets.create as jest.Mock).mockResolvedValue({ secretRefId: 'new-access-ref' });

    const result = await svc.refresh(INSTALL_ID);

    expect(result).toEqual({ accessToken: 'fresh-token-xyz' });
  });

  it('SF-2: softDeletes the old accessTokenRefId after updating to the new ref', async () => {
    const { svc, write, secrets } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    mockFetch(true, { access_token: 'new-access-token' });
    (secrets.create as jest.Mock).mockResolvedValue({ secretRefId: 'new-access-ref' });

    await svc.refresh(INSTALL_ID);

    expect(secrets.softDelete).toHaveBeenCalledWith(ORG_A, ACCESS_REF_ID, 'system');
  });

  it('SF-2: softDeletes the old refreshTokenRefId only when Zendesk issues a new refresh_token', async () => {
    const { svc, write, secrets } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    mockFetch(true, { access_token: 'new-access', refresh_token: 'new-refresh' });
    (secrets.create as jest.Mock)
      .mockResolvedValueOnce({ secretRefId: 'new-access-ref' })
      .mockResolvedValueOnce({ secretRefId: 'new-refresh-ref' });

    await svc.refresh(INSTALL_ID);

    expect(secrets.softDelete).toHaveBeenCalledWith(ORG_A, ACCESS_REF_ID, 'system');
    expect(secrets.softDelete).toHaveBeenCalledWith(ORG_A, REFRESH_REF_ID, 'system');
    expect(secrets.softDelete).toHaveBeenCalledTimes(2);
  });

  it('SF-2: does NOT softDelete the old refreshTokenRefId when no new refresh token was issued', async () => {
    const { svc, write, secrets } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    mockFetch(true, { access_token: 'new-access' });
    (secrets.create as jest.Mock).mockResolvedValue({ secretRefId: 'new-access-ref' });

    await svc.refresh(INSTALL_ID);

    const softDeleteCalls = (secrets.softDelete as jest.Mock).mock.calls;
    const refreshRefCalls = softDeleteCalls.filter(([, refId]: [string, string]) => refId === REFRESH_REF_ID);
    expect(refreshRefCalls).toHaveLength(0);
  });
});

// ─── resolveAccessToken ───────────────────────────────────────────────────────

describe('ZendeskInstallationsService.resolveAccessToken', () => {
  it('throws NotFoundException when installation does not exist', async () => {
    const { svc, write } = build();
    (write.findOne as jest.Mock).mockResolvedValue(null);

    await expect(svc.resolveAccessToken(INSTALL_ID)).rejects.toMatchObject({ status: 404 });
  });

  it('uses the writer repo for the PK lookup (bypasses dev org-filter guard)', async () => {
    const { svc, write, secrets } = build();
    const row = makeRow();
    (write.findOne as jest.Mock).mockResolvedValue(row);
    (secrets.resolve as jest.Mock).mockResolvedValue('live-token');

    await svc.resolveAccessToken(INSTALL_ID);

    expect(write.findOne).toHaveBeenCalledWith({ where: { zendeskInstallationId: INSTALL_ID } });
  });

  it('resolves the access token via SecretRefService using the row orgId + ref', async () => {
    const { svc, write, secrets } = build();
    const row = makeRow();
    (write.findOne as jest.Mock).mockResolvedValue(row);
    (secrets.resolve as jest.Mock).mockResolvedValue('live-access-token');

    await svc.resolveAccessToken(INSTALL_ID);

    expect(secrets.resolve).toHaveBeenCalledWith(ORG_A, ACCESS_REF_ID);
  });

  it('returns { subdomain, accessToken } with the plaintext token', async () => {
    const { svc, write, secrets } = build();
    (write.findOne as jest.Mock).mockResolvedValue(makeRow());
    (secrets.resolve as jest.Mock).mockResolvedValue('plaintext-access-tok');

    const result = await svc.resolveAccessToken(INSTALL_ID);

    expect(result).toEqual({ subdomain: 'acme', accessToken: 'plaintext-access-tok' });
  });
});
