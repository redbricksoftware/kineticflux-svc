import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg';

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

    it('401 — no auth', () =>
      request(app.getHttpServer()).get(route).expect(401));

    it('403 — org-scoped admin', () =>
      request(app.getHttpServer())
        .get(route)
        .set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`)
        .expect(403));

    it('200 — platform admin — body has kpis.runsTotal, runsOverTime, topOrgs', async () => {
      const res = await request(app.getHttpServer())
        .get(route)
        .set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`)
        .expect(200);

      expect(res.body).toHaveProperty('kpis');
      expect(typeof res.body.kpis.runsTotal).toBe('number');
      expect(Number.isNaN(res.body.kpis.runsTotal)).toBe(false);
      expect(Array.isArray(res.body.runsOverTime)).toBe(true);
      expect(Array.isArray(res.body.topOrgs)).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // GET /platform/flows
  // ---------------------------------------------------------------------------

  describe('GET /platform/flows', () => {
    const route = '/platform/flows';

    it('401 — no auth', () =>
      request(app.getHttpServer()).get(route).expect(401));

    it('403 — org-scoped admin', () =>
      request(app.getHttpServer())
        .get(route)
        .set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`)
        .expect(403));

    it('200 — platform admin — items array + nextCursor field', async () => {
      const res = await request(app.getHttpServer())
        .get(route)
        .set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`)
        .expect(200);

      expect(Array.isArray(res.body.items)).toBe(true);
      expect(res.body).toHaveProperty('nextCursor');
    });
  });

  // ---------------------------------------------------------------------------
  // GET /platform/flows/:orgId/:flowId
  // ---------------------------------------------------------------------------

  describe('GET /platform/flows/:orgId/:flowId', () => {
    it('401 — no auth', () => {
      const orgId = seeded.orgs[0].organizationId;
      const flowId = seeded.flowsByOrg[orgId][0];
      return request(app.getHttpServer())
        .get(`/platform/flows/${orgId}/${flowId}`)
        .expect(401);
    });

    it('403 — org-scoped admin', () => {
      const orgId = seeded.orgs[0].organizationId;
      const flowId = seeded.flowsByOrg[orgId][0];
      return request(app.getHttpServer())
        .get(`/platform/flows/${orgId}/${flowId}`)
        .set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`)
        .expect(403);
    });

    it('200 — platform admin — flowId, name, organizationId, data present', async () => {
      const orgId = seeded.orgs[0].organizationId;
      const flowId = seeded.flowsByOrg[orgId][0];

      const res = await request(app.getHttpServer())
        .get(`/platform/flows/${orgId}/${flowId}`)
        .set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`)
        .expect(200);

      expect(res.body).toHaveProperty('flowId');
      expect(res.body).toHaveProperty('name');
      expect(res.body).toHaveProperty('organizationId');
      expect(res.body).toHaveProperty('data');
    });
  });

  // ---------------------------------------------------------------------------
  // GET /platform/drift
  // ---------------------------------------------------------------------------

  describe('GET /platform/drift', () => {
    const route = '/platform/drift';

    it('401 — no auth', () =>
      request(app.getHttpServer()).get(route).expect(401));

    it('403 — org-scoped admin', () =>
      request(app.getHttpServer())
        .get(route)
        .set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`)
        .expect(403));

    it('200 — platform admin — items array + nextCursor field', async () => {
      const res = await request(app.getHttpServer())
        .get(route)
        .set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`)
        .expect(200);

      expect(Array.isArray(res.body.items)).toBe(true);
      expect(res.body).toHaveProperty('nextCursor');
    });
  });

  // ---------------------------------------------------------------------------
  // GET /platform/runs/failed
  // ---------------------------------------------------------------------------

  describe('GET /platform/runs/failed', () => {
    const route = '/platform/runs/failed';

    it('401 — no auth', () =>
      request(app.getHttpServer()).get(route).expect(401));

    it('403 — org-scoped admin', () =>
      request(app.getHttpServer())
        .get(route)
        .set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`)
        .expect(403));

    it('200 — platform admin — items array; every present item has status FAILED', async () => {
      const res = await request(app.getHttpServer())
        .get(route)
        .set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`)
        .expect(200);

      expect(Array.isArray(res.body.items)).toBe(true);
      for (const item of res.body.items as Array<{ status: string }>) {
        expect(item.status).toBe('FAILED');
      }
    });
  });

  // ---------------------------------------------------------------------------
  // GET /platform/audit-log
  // ---------------------------------------------------------------------------

  describe('GET /platform/audit-log', () => {
    const route = '/platform/audit-log';

    it('401 — no auth', () =>
      request(app.getHttpServer()).get(route).expect(401));

    it('403 — org-scoped admin', () =>
      request(app.getHttpServer())
        .get(route)
        .set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`)
        .expect(403));

    it('200 — platform admin — items array + nextCursor field', async () => {
      const res = await request(app.getHttpServer())
        .get(route)
        .set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`)
        .expect(200);

      expect(Array.isArray(res.body.items)).toBe(true);
      expect(res.body).toHaveProperty('nextCursor');
    });
  });
});
