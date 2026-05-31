import { NotFoundException } from '@nestjs/common';
import { Alert, AlertKindENUM, AlertSeverityENUM, AlertSourceENUM, User } from '@kineticflux/shared-dto';
import { Repository, type Relation } from 'typeorm';
import { AlertsQueryService } from './alertsQuery.service.js';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function makeAlert(overrides: Partial<Alert> = {}): Alert {
  return {
    alertId: 'alert-1',
    organizationId: ORG_A,
    kind: AlertKindENUM.RUN_FAILED,
    severity: AlertSeverityENUM.ERROR,
    title: 'Flow failed',
    body: null,
    source: AlertSourceENUM.FLOW,
    sourceId: 'flow-1',
    impact: { count: 1 },
    ackBy: null,
    ackAt: null,
    resolvedAt: null,
    relatedAlertId: null,
    createdAt: new Date('2026-05-09T11:00:00.000Z'),
    standardFields: { modifiedByUser: null as unknown as Relation<User> },
    ...overrides,
  } as Alert;
}

function build() {
  interface FakeQb {
    andWhere: jest.Mock;
    orderBy: jest.Mock;
    take: jest.Mock;
    getMany: jest.Mock;
  }
  const qbState: { wheres: Array<{ sql: string; params: Record<string, unknown> }>; rows: Alert[]; order?: { col: string; dir: 'ASC' | 'DESC' }; limit?: number } = { wheres: [], rows: [] };
  const qb: FakeQb = {
    andWhere: jest.fn((sql: string, params?: Record<string, unknown>) => {
      qbState.wheres.push({ sql, params: params ?? {} });
      return qb;
    }),
    orderBy: jest.fn((col: string, dir: 'ASC' | 'DESC') => {
      qbState.order = { col, dir };
      return qb;
    }),
    take: jest.fn((n: number) => {
      qbState.limit = n;
      return qb;
    }),
    getMany: jest.fn(() => Promise.resolve(qbState.rows)),
  };
  const repo = {
    createQueryBuilder: jest.fn().mockReturnValue(qb),
    findOne: jest.fn(),
  };
  const svc = new AlertsQueryService(repo as unknown as Repository<Alert>);
  return { svc, repo, qb, qbState };
}

describe('AlertsQueryService', () => {
  describe('list', () => {
    it('always scopes by organizationId', async () => {
      const { svc, qbState } = build();
      await svc.list(ORG_A, {});
      expect(qbState.wheres[0].sql).toContain('organizationId');
      expect(qbState.wheres[0].params).toEqual({ orgId: ORG_A });
    });

    it('defaults to last 1h, unacked, unresolved', async () => {
      const { svc, qbState } = build();
      await svc.list(ORG_A, {});
      const sqls = qbState.wheres.map((w) => w.sql).join('\n');
      expect(sqls).toContain('createdAt >= :since');
      expect(sqls).toContain('ackAt IS NULL');
      expect(sqls).toContain('resolvedAt IS NULL');
    });

    it('honors ackOnly=all and resolved=all (no ack/resolved predicates)', async () => {
      const { svc, qbState } = build();
      await svc.list(ORG_A, { ackOnly: 'all', resolved: 'all' });
      const sqls = qbState.wheres.map((w) => w.sql).join('\n');
      expect(sqls).not.toContain('ackAt IS NULL');
      expect(sqls).not.toContain('resolvedAt IS NULL');
      expect(sqls).not.toContain('ackAt IS NOT NULL');
      expect(sqls).not.toContain('resolvedAt IS NOT NULL');
    });

    it('applies severity / source / kind CSV filters', async () => {
      const { svc, qbState } = build();
      await svc.list(ORG_A, {
        severity: [AlertSeverityENUM.ERROR, AlertSeverityENUM.CRITICAL],
        source: [AlertSourceENUM.FLOW],
        kind: [AlertKindENUM.RUN_FAILED],
      });
      const sqls = qbState.wheres.map((w) => w.sql).join('\n');
      expect(sqls).toContain('severity IN');
      expect(sqls).toContain('source IN');
      expect(sqls).toContain('kind IN');
    });

    it('orders by createdAt DESC and applies limit', async () => {
      const { svc, qbState } = build();
      await svc.list(ORG_A, { limit: 10 });
      expect(qbState.order).toEqual({ col: 'alert.createdAt', dir: 'DESC' });
      expect(qbState.limit).toBe(10);
    });

    it('returns DTO shape with ageMs and ISO timestamps', async () => {
      const { svc, qbState } = build();
      qbState.rows = [makeAlert()];
      const out = await svc.list(ORG_A, {});
      expect(out[0].alertId).toBe('alert-1');
      expect(typeof out[0].createdAt).toBe('string');
      expect(typeof out[0].ageMs).toBe('number');
      expect(out[0].ageMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('get', () => {
    it('returns the alert when in-org', async () => {
      const { svc, repo } = build();
      repo.findOne.mockResolvedValueOnce(makeAlert());
      const out = await svc.get(ORG_A, 'alert-1');
      expect(out.alertId).toBe('alert-1');
    });

    it('throws NotFoundException for unknown id (cross-org leak guard)', async () => {
      const { svc, repo } = build();
      repo.findOne.mockResolvedValueOnce(null);
      await expect(svc.get(ORG_A, 'alert-other-org')).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
