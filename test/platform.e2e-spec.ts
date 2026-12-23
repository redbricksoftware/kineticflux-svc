import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';
import { httpServer, jsonBody } from './helpers/http.js';

/**
 * e2e for /platform/* routes.
 *
 * Covers per-route:
 *  1. 401 — no auth header
 *  2. 403 — org-scoped admin (lacks platform-level membership)
 *  3. 200 — platform admin — response shape assertions
 */
describe('/platform/* RBAC enforcement (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let seeded: SeededMultiOrg;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    seeded = await seedMultiOrg(ds, jwt);
  });

  afterAll(async () => {
    await seeded.cleanup();
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // GET /platform/dashboard
  // ---------------------------------------------------------------------------

  describe('GET /platform/dashboard', () => {
    const route = '/platform/dashboard';

    it('401 — no auth', () => request(httpServer(app)).get(route).expect(401));

    it('403 — org-scoped admin', () => request(httpServer(app)).get(route).set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`).expect(403));

    it('200 — platform admin — body has kpis.runsTotal, runsOverTime, topOrgs', async () => {
      const res = await request(httpServer(app)).get(route).set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<{ kpis: { runsTotal: number }; runsOverTime: unknown[]; topOrgs: unknown[] }>(res);
      expect(body).toHaveProperty('kpis');
      expect(typeof body.kpis.runsTotal).toBe('number');
      expect(Number.isNaN(body.kpis.runsTotal)).toBe(false);
      expect(Array.isArray(body.runsOverTime)).toBe(true);
      expect(Array.isArray(body.topOrgs)).toBe(true);
    });

    it('counts a run that timed out as a failed one, like the dashboard of an organization (svc-086-03)', async () => {
      const { organizationId } = seeded.orgs[1];
      const read = async (): Promise<{ failed: number; inBuckets: number; ofOrg: number | undefined }> => {
        const res = await request(httpServer(app)).get(route).set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`).expect(200);
        const body = jsonBody<{ kpis: { runsFailed: number }; runsOverTime: Array<{ failure: number }>; topOrgs: Array<{ organizationId: string; runsFailed: number }> }>(res);
        return {
          failed: body.kpis.runsFailed,
          inBuckets: body.runsOverTime.reduce((sum, b) => sum + b.failure, 0),
          ofOrg: body.topOrgs.find((o) => o.organizationId === organizationId)?.runsFailed,
        };
      };
      const before = await read();
      const flowRunId = seeded.failedRunsByOrg[organizationId];
      await ds.query(`UPDATE flow_runs SET status = 'TIMED_OUT' WHERE "flowRunId" = $1`, [flowRunId]);
      try {
        expect(await read()).toEqual(before);
      } finally {
        await ds.query(`UPDATE flow_runs SET status = 'FAILED' WHERE "flowRunId" = $1`, [flowRunId]);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // GET /platform/flows
  // ---------------------------------------------------------------------------

  describe('GET /platform/flows', () => {
    const route = '/platform/flows';

    it('401 — no auth', () => request(httpServer(app)).get(route).expect(401));

    it('403 — org-scoped admin', () => request(httpServer(app)).get(route).set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`).expect(403));

    it('200 — platform admin — items array + nextCursor field', async () => {
      const res = await request(httpServer(app)).get(route).set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<{ items: unknown[]; nextCursor: unknown }>(res);
      expect(Array.isArray(body.items)).toBe(true);
      expect(body).toHaveProperty('nextCursor');
    });
  });

  // ---------------------------------------------------------------------------
  // GET /platform/flows/:orgId/:flowId
  // ---------------------------------------------------------------------------

  describe('GET /platform/flows/:orgId/:flowId', () => {
    it('401 — no auth', () => {
      const orgId = seeded.orgs[0].organizationId;
      const flowId = seeded.flowsByOrg[orgId][0];
      return request(httpServer(app)).get(`/platform/flows/${orgId}/${flowId}`).expect(401);
    });

    it('403 — org-scoped admin', () => {
      const orgId = seeded.orgs[0].organizationId;
      const flowId = seeded.flowsByOrg[orgId][0];
      return request(httpServer(app)).get(`/platform/flows/${orgId}/${flowId}`).set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`).expect(403);
    });

    it('200 — platform admin — flowId, name, organizationId, data present', async () => {
      const orgId = seeded.orgs[0].organizationId;
      const flowId = seeded.flowsByOrg[orgId][0];

      const res = await request(httpServer(app)).get(`/platform/flows/${orgId}/${flowId}`).set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<{ flowId: string; name: string; organizationId: string; data: unknown }>(res);
      expect(body).toHaveProperty('flowId');
      expect(body).toHaveProperty('name');
      expect(body).toHaveProperty('organizationId');
      expect(body).toHaveProperty('data');
    });
  });

  // ---------------------------------------------------------------------------
  // GET /platform/drift
  // ---------------------------------------------------------------------------

  describe('GET /platform/drift', () => {
    const route = '/platform/drift';

    it('401 — no auth', () => request(httpServer(app)).get(route).expect(401));

    it('403 — org-scoped admin', () => request(httpServer(app)).get(route).set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`).expect(403));

    it('200 — platform admin — items array + nextCursor field', async () => {
      const res = await request(httpServer(app)).get(route).set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<{ items: unknown[]; nextCursor: unknown }>(res);
      expect(Array.isArray(body.items)).toBe(true);
      expect(body).toHaveProperty('nextCursor');
    });
  });

  // ---------------------------------------------------------------------------
  // GET /platform/runs/failed
  // ---------------------------------------------------------------------------

  describe('GET /platform/runs/failed', () => {
    const route = '/platform/runs/failed';

    it('401 — no auth', () => request(httpServer(app)).get(route).expect(401));

    it('403 — org-scoped admin', () => request(httpServer(app)).get(route).set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`).expect(403));

    it('200 — platform admin — items array; every present item has status FAILED, and seeded FAILED runs are returned', async () => {
      const res = await request(httpServer(app)).get(route).set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<{ items: { id?: string; flowRunId?: string; status: string }[] }>(res);
      expect(Array.isArray(body.items)).toBe(true);

      // Positive assertion: at least one of the seeded FAILED runs per org must
      // appear. Without this, an empty-items response passes the loop below vacuously.
      const seededFailedIds = new Set(Object.values(seeded.failedRunsByOrg));
      const returnedIds = new Set(body.items.map((item) => item.id ?? item.flowRunId));
      const seededRunsPresent = [...seededFailedIds].some((id) => returnedIds.has(id));
      expect(seededRunsPresent).toBe(true);

      // Every returned item must carry status FAILED.
      for (const item of body.items) {
        expect(item.status).toBe('FAILED');
      }
    });

    it.each(['flows', 'organizations'])('shows a run, in the list and by itself, although it is one of deleted %s (svc-088-02)', async (table) => {
      const { organizationId } = seeded.orgs[2];
      const flowRunId = seeded.failedRunsByOrg[organizationId];
      const get = (url: string) => request(httpServer(app)).get(url).set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`);
      const listed = async (): Promise<string[]> => jsonBody<{ items: Array<{ flowRunId: string }> }>(await get(`${route}?organizationId=${organizationId}`).expect(200)).items.map((r) => r.flowRunId);
      const setDeleted = (what: string, value: string): Promise<unknown> => ds.query(`UPDATE ${what} SET "deletedDate" = ${value} WHERE "organizationId" = $1`, [organizationId]);

      await setDeleted(table, 'now()');
      try {
        expect(await listed()).toEqual([flowRunId]);
        await get(`/platform/runs/${flowRunId}`).expect(200);
      } finally {
        await setDeleted(table, 'NULL');
      }

      // A run that is itself deleted stays out.
      await setDeleted('flow_runs', 'now()');
      try {
        expect(await listed()).toEqual([]);
        await get(`/platform/runs/${flowRunId}`).expect(404);
      } finally {
        await setDeleted('flow_runs', 'NULL');
      }
    });
  });

  // ---------------------------------------------------------------------------
  // GET /platform/audit-log
  // ---------------------------------------------------------------------------

  describe('GET /platform/audit-log', () => {
    const route = '/platform/audit-log';

    it('401 — no auth', () => request(httpServer(app)).get(route).expect(401));

    it('403 — org-scoped admin', () => request(httpServer(app)).get(route).set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`).expect(403));

    it('200 — platform admin — items array + nextCursor field', async () => {
      const res = await request(httpServer(app)).get(route).set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<{ items: unknown[]; nextCursor: unknown }>(res);
      expect(Array.isArray(body.items)).toBe(true);
      expect(body).toHaveProperty('nextCursor');
    });
  });
});
