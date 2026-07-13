import { FindOperator } from 'typeorm';
import { OAuthClientKindENUM } from '@kineticflux/shared-dto/enums/oauthClient.enum';
import type { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { OauthAuditService } from './oauthAudit.service.js';
import { OauthGcService } from './oauthGc.service.js';

const HOUR = 60 * 60 * 1000;
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms);
const ahead = (ms: number) => new Date(NOW + ms);

type Row = Record<string, unknown>;

/** True when `field` satisfies `cond`, honoring the LessThan / In FindOperators the GC uses. */
function satisfies(field: unknown, cond: unknown): boolean {
  if (cond instanceof FindOperator) {
    if (cond.type === 'lessThan') return (field as Date).getTime() < (cond.value as Date).getTime();
    if (cond.type === 'in') return (cond.value as unknown[]).includes(field);
    throw new Error(`unsupported FindOperator in test fake: ${cond.type}`);
  }
  return field === cond;
}

function whereMatch(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, cond]) => satisfies(row[key], cond));
}

/**
 * Map-backed fake repository with real delete/find semantics against a shared
 * store — so the test proves the GC actually removes stale rows and SPARES live
 * ones, not merely that it called a mock. Supports the two query shapes the GC
 * uses: `delete({ <field>: LessThan|In|value })` and `find({ where, select })`.
 */
function makeRepo(store: Map<string, Row>) {
  return {
    delete: jest.fn((criteria: Record<string, unknown>) => {
      let affected = 0;
      for (const [key, row] of [...store.entries()]) {
        if (whereMatch(row, criteria)) {
          store.delete(key);
          affected += 1;
        }
      }
      return Promise.resolve({ affected, raw: [] });
    }),
    find: jest.fn(({ where }: { where: Record<string, unknown>; select?: unknown }) => {
      const out: Row[] = [];
      for (const row of store.values()) if (whereMatch(row, where)) out.push(row);
      return Promise.resolve(out);
    }),
  };
}

describe('OauthGcService', () => {
  let codes: Map<string, Row>;
  let pending: Map<string, Row>;
  let refresh: Map<string, Row>;
  let clients: Map<string, Row>;
  let grants: Map<string, Row>;
  let emitter: { emit: jest.Mock };
  let leaderLock: { acquire: jest.Mock; release: jest.Mock };
  let service: OauthGcService;

  function seed(): void {
    // Authorization codes: 1 expired, 1 live.
    codes.set('code-expired', { id: 'code-expired', expiresAt: ago(HOUR) });
    codes.set('code-live', { id: 'code-live', expiresAt: ahead(30 * 1000) });

    // Pending authorizations: 2 expired, 1 live.
    pending.set('pa-1', { id: 'pa-1', expiresAt: ago(HOUR) });
    pending.set('pa-2', { id: 'pa-2', expiresAt: ago(2 * HOUR) });
    pending.set('pa-live', { id: 'pa-live', expiresAt: ahead(5 * 60 * 1000) });

    // Refresh tokens: R1 live (keeps client_C), R2 expired (belongs to client_F → reaped after).
    refresh.set('r-live-C', { id: 'r-live-C', clientId: 'client_C', expiresAt: ahead(10 * 24 * HOUR) });
    refresh.set('r-expired-F', { id: 'r-expired-F', clientId: 'client_F', expiresAt: ago(24 * HOUR) });

    // Consent grants: only client_B has one.
    grants.set('g-B', { id: 'g-B', clientId: 'client_B' });

    // Clients.
    clients.set('client_A', { clientId: 'client_A', kind: OAuthClientKindENUM.DYNAMIC, createdAt: ago(48 * HOUR) }); // orphan → reap
    clients.set('client_B', { clientId: 'client_B', kind: OAuthClientKindENUM.DYNAMIC, createdAt: ago(48 * HOUR) }); // has grant → spare
    clients.set('client_C', { clientId: 'client_C', kind: OAuthClientKindENUM.DYNAMIC, createdAt: ago(48 * HOUR) }); // live refresh → spare
    clients.set('client_D', { clientId: 'client_D', kind: OAuthClientKindENUM.DYNAMIC, createdAt: ago(1 * HOUR) }); // too young → spare
    clients.set('client_E', { clientId: 'client_E', kind: OAuthClientKindENUM.CONFIDENTIAL, createdAt: ago(48 * HOUR) }); // confidential → spare
    clients.set('client_F', { clientId: 'client_F', kind: OAuthClientKindENUM.DYNAMIC, createdAt: ago(48 * HOUR) }); // only expired refresh → reap
  }

  beforeEach(() => {
    codes = new Map();
    pending = new Map();
    refresh = new Map();
    clients = new Map();
    grants = new Map();
    emitter = { emit: jest.fn() };
    leaderLock = { acquire: jest.fn().mockResolvedValue(true), release: jest.fn().mockResolvedValue(undefined) };

    // Real audit service over a fake emitter — this also proves the GC_SWEPT
    // summary keys pass the payload-hygiene guard (they would throw otherwise).
    const audit = new OauthAuditService(emitter as unknown as KFEventEmitterV2);

    service = new OauthGcService(
      makeRepo(codes) as never,
      makeRepo(pending) as never,
      makeRepo(refresh) as never,
      makeRepo(clients) as never,
      makeRepo(grants) as never,
      leaderLock as unknown as RedisLeaderLockService,
      audit,
    );
  });

  describe('run', () => {
    it('deletes expired codes/pending/refresh and abandoned DYNAMIC clients, sparing live rows', async () => {
      seed();

      const counts = await service.run();

      expect(counts).toEqual({ expiredAuthorizations: 1, expiredPendingRequests: 2, expiredRefresh: 1, orphanedClients: 2 });

      // Expired short-lived rows gone; live ones spared.
      expect([...codes.keys()]).toEqual(['code-live']);
      expect([...pending.keys()]).toEqual(['pa-live']);
      expect([...refresh.keys()]).toEqual(['r-live-C']);

      // Orphans A + F reaped; B (grant), C (live refresh), D (young), E (confidential) spared.
      expect(new Set(clients.keys())).toEqual(new Set(['client_B', 'client_C', 'client_D', 'client_E']));
    });

    it('emits a GC_SWEPT summary carrying only counts (passes the audit hygiene guard)', async () => {
      seed();

      await service.run();

      expect(emitter.emit).toHaveBeenCalledTimes(1);
      expect(emitter.emit).toHaveBeenCalledWith('oauth.gc.swept', {
        expiredAuthorizations: 1,
        expiredPendingRequests: 2,
        expiredRefresh: 1,
        orphanedClients: 2,
      });
    });

    it('is a clean no-op (all zero) when nothing is stale', async () => {
      // Only live rows + one young DYNAMIC client.
      codes.set('code-live', { id: 'code-live', expiresAt: ahead(HOUR) });
      clients.set('client_young', { clientId: 'client_young', kind: OAuthClientKindENUM.DYNAMIC, createdAt: ago(HOUR) });

      const counts = await service.run();

      expect(counts).toEqual({ expiredAuthorizations: 0, expiredPendingRequests: 0, expiredRefresh: 0, orphanedClients: 0 });
      expect(codes.size).toBe(1);
      expect(clients.size).toBe(1);
    });
  });

  describe('scheduledSweep (leader lock)', () => {
    it('runs the sweep and releases the lock when leadership is won', async () => {
      const runSpy = jest.spyOn(service, 'run').mockResolvedValue({ expiredAuthorizations: 0, expiredPendingRequests: 0, expiredRefresh: 0, orphanedClients: 0 });

      await service.scheduledSweep();

      expect(leaderLock.acquire).toHaveBeenCalledWith('cron:oauth-gc', 60_000);
      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(leaderLock.release).toHaveBeenCalledWith('cron:oauth-gc');
    });

    it('skips the sweep entirely when another replica holds the lock', async () => {
      leaderLock.acquire.mockResolvedValue(false);
      const runSpy = jest.spyOn(service, 'run');

      await service.scheduledSweep();

      expect(runSpy).not.toHaveBeenCalled();
      expect(leaderLock.release).not.toHaveBeenCalled();
    });

    it('treats a Redis error as skip (no sweep, no throw)', async () => {
      leaderLock.acquire.mockRejectedValue(new Error('redis down'));
      const runSpy = jest.spyOn(service, 'run');

      await expect(service.scheduledSweep()).resolves.toBeUndefined();
      expect(runSpy).not.toHaveBeenCalled();
      expect(leaderLock.release).not.toHaveBeenCalled();
    });
  });
});
