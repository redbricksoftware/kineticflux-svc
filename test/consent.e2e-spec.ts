import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, IsNull } from 'typeorm';
import request from 'supertest';
import {
  AcknowledgeConsentDTO,
  ConsentAckModeENUM,
  ConsentAcknowledgement,
  ConsentFeatureKeyENUM,
  ConsentFrequencyENUM,
  ConsentGateTypeENUM,
  ConsentNotice,
  ConsentNoticeStatusENUM,
  CreateConsentNoticeDTO,
  PendingConsentNoticeDTO,
  PermissionENUM,
  Role,
  RoleENUM,
  RoleMembership,
} from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AccessTokenGuard } from '../src/auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../src/auth/guards/permissionsREST.guard.js';
import { NoPermissionCheck } from '../src/auth/decorators/permissions.decorator.js';
import { RequiresConsent } from '../src/consent/decorators/consent.decorators.js';
import { ConsentEvaluationService } from '../src/consent/services/consentEvaluation.service.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';
import { httpServer, jsonBody } from './helpers/http.js';

/**
 * No real route is consent-gated yet (that lands with the first consuming
 * feature, spec 2) — so this spec defines its own probe controller to exercise
 * the global ConsentGuard end to end: one route behind @RequiresConsent(FEATURE),
 * one plain @NoPermissionCheck() route with no feature gate (still subject to
 * the guard's always-on APP_WIDE check).
 */
// Probe uses COMMUNITY_FORUM (not COMMUNITY_TEMPLATES): the
// SeedCommunityTemplatesDisclaimer migration seeds a real ACTIVE
// FEATURE/COMMUNITY_TEMPLATES notice on every fresh DB (production fixture,
// shipped 2026-07-11), which would gate this probe before the suite ever
// creates its own notice and make "DRAFT never gates" + the notices[0]
// ordering assertions depend on migration-owned data. COMMUNITY_FORUM has no
// seed — this suite's own notice is the only one that can ever gate it.
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/consent-probe')
class ConsentProbeController {
  @NoPermissionCheck()
  @RequiresConsent(ConsentFeatureKeyENUM.COMMUNITY_FORUM)
  @Get('gated')
  gated(): { ok: boolean } {
    return { ok: true };
  }

  @NoPermissionCheck()
  @Get('plain')
  plain(): { ok: boolean } {
    return { ok: true };
  }
}

describe('Consent notices (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let evaluation: ConsentEvaluationService;

  let admin: BootstrappedUser; // platform-wide CONSENT_NOTICE_MANAGE (organizationId: null)
  let orgA: SeededFixture;
  let orgB: SeededFixture;
  let member: BootstrappedUser; // MEMBER in orgA
  let orgAdmin: BootstrappedUser; // ADMIN in orgA
  let otherOrgUser: BootstrappedUser; // MEMBER in orgB — used for the cross-org check

  const createdNoticeIds: string[] = [];

  // Populated across the ordered scenarios below.
  let notice: ConsentNotice; // FEATURE / PER_USER / EVERY_TIME
  let appWideNotice: ConsentNotice; // APP_WIDE / ORG / ONCE

  const gatedUrl = (orgId: string): string => `/organizations/${orgId}/consent-probe/gated`;
  const plainUrl = (orgId: string): string => `/organizations/${orgId}/consent-probe/plain`;
  const pendingUrl = (orgId: string): string => `/organizations/${orgId}/consent/pending`;
  const acknowledgeUrl = (orgId: string, noticeId: string): string => `/organizations/${orgId}/consent/${noticeId}/acknowledge`;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule], controllers: [ConsentProbeController] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    evaluation = module.get(ConsentEvaluationService);

    admin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.CONSENT_NOTICE_MANAGE]);
    orgA = await seedOrgAndFlow(ds);
    orgB = await seedOrgAndFlow(ds);
    member = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [], RoleENUM.MEMBER);
    orgAdmin = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [], RoleENUM.ADMIN);
    otherOrgUser = await bootstrapTestUser(ds, orgB.org.organizationId, jwt, [], RoleENUM.MEMBER);
  }, 60_000);

  afterAll(async () => {
    // ConsentAcknowledgement.notice carries ON DELETE CASCADE, so deleting the
    // notices takes their ack rows with them — no separate ack cleanup needed.
    if (createdNoticeIds.length > 0) {
      await ds.getRepository(ConsentNotice).delete(createdNoticeIds.map((id) => ({ noticeId: id })));
    }
    await deleteBootstrappedUser(ds, member);
    await deleteBootstrappedUser(ds, orgAdmin);
    await deleteBootstrappedUser(ds, otherOrgUser);
    await deleteBootstrappedUser(ds, admin);
    await deleteSeededOrg(ds, orgA.org.organizationId);
    await deleteSeededOrg(ds, orgB.org.organizationId);
    await app.close();
  });

  // ─── 1. DRAFT notices don't gate ─────────────────────────────────────────

  describe('1. DRAFT notice does not gate', () => {
    it('admin creates a FEATURE/PER_USER/EVERY_TIME notice → 201 DRAFT', async () => {
      const dto: CreateConsentNoticeDTO = {
        key: `consent-probe-feature-e2e-${Date.now()}`,
        title: 'Community Forum Disclaimer',
        body: 'The community forum is user-submitted and not vetted by kineticflux.',
        gateType: ConsentGateTypeENUM.FEATURE,
        featureKey: ConsentFeatureKeyENUM.COMMUNITY_FORUM,
        ackMode: ConsentAckModeENUM.PER_USER,
        targetRoles: [],
        frequency: ConsentFrequencyENUM.EVERY_TIME,
        everyTimeTtlHours: 24,
      };
      const res = await request(httpServer(app)).post('/admin/consent-notices').set('Authorization', `Bearer ${admin.accessToken}`).send(dto).expect(201);

      notice = jsonBody<ConsentNotice>(res);
      createdNoticeIds.push(notice.noticeId);
      expect(notice.status).toBe(ConsentNoticeStatusENUM.DRAFT);
    });

    it('regular user GET gated → 200 (a DRAFT notice never gates)', async () => {
      await request(httpServer(app)).get(gatedUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${member.accessToken}`).expect(200);
    });
  });

  // ─── 2. Publishing turns the feature gate on, scoped to the feature ─────

  describe('2. ACTIVE FEATURE notice gates only the feature route', () => {
    it('admin publishes the notice', async () => {
      const res = await request(httpServer(app)).post(`/admin/consent-notices/${notice.noticeId}/publish`).set('Authorization', `Bearer ${admin.accessToken}`).expect(201);
      notice = jsonBody<ConsentNotice>(res);
      expect(notice.status).toBe(ConsentNoticeStatusENUM.ACTIVE);
      // The 10s active-notice cache spans this publish and the very next
      // request below — force a re-read so the guard sees it immediately.
      evaluation.invalidateNoticeCache();
    });

    it('GET gated → 403 CONSENT_REQUIRED, listing the notice', async () => {
      const res = await request(httpServer(app)).get(gatedUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${member.accessToken}`).expect(403);
      const body = jsonBody<{ code: string; notices: PendingConsentNoticeDTO[] }>(res);
      expect(body.code).toBe('CONSENT_REQUIRED');
      expect(body.notices[0].key).toBe(notice.key);
    });

    it('GET plain → 200 (the FEATURE gate does not leak to an ungated route)', async () => {
      await request(httpServer(app)).get(plainUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${member.accessToken}`).expect(200);
    });
  });

  // ─── 3. Pending list ──────────────────────────────────────────────────────

  describe('3. Pending list', () => {
    it('GET pending includes the notice — satisfied:false, canSign:true', async () => {
      const res = await request(httpServer(app)).get(pendingUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${member.accessToken}`).expect(200);
      const pending = jsonBody<PendingConsentNoticeDTO[]>(res);
      const mine = pending.find((p) => p.noticeId === notice.noticeId);
      expect(mine).toBeDefined();
      expect(mine?.satisfied).toBe(false);
      expect(mine?.canSign).toBe(true);
    });
  });

  // ─── 4. Acknowledge ────────────────────────────────────────────────────────

  describe('4. Acknowledge', () => {
    it('acknowledge with the wrong noticeVersion → 409', async () => {
      const dto: AcknowledgeConsentDTO = { noticeVersion: notice.version + 1 };
      await request(httpServer(app)).post(acknowledgeUrl(orgA.org.organizationId, notice.noticeId)).set('Authorization', `Bearer ${member.accessToken}`).send(dto).expect(409);
    });

    it('acknowledge with the current version → 204', async () => {
      const dto: AcknowledgeConsentDTO = { noticeVersion: notice.version };
      await request(httpServer(app)).post(acknowledgeUrl(orgA.org.organizationId, notice.noticeId)).set('Authorization', `Bearer ${member.accessToken}`).send(dto).expect(204);
    });

    it('GET gated → 200 now that the notice is acknowledged', async () => {
      await request(httpServer(app)).get(gatedUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${member.accessToken}`).expect(200);
    });

    it('pending still lists the EVERY_TIME notice, now satisfied:true', async () => {
      const res = await request(httpServer(app)).get(pendingUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${member.accessToken}`).expect(200);
      const pending = jsonBody<PendingConsentNoticeDTO[]>(res);
      const mine = pending.find((p) => p.noticeId === notice.noticeId);
      expect(mine).toBeDefined();
      expect(mine?.satisfied).toBe(true);
    });
  });

  // ─── 5. Version bump invalidates prior acks ──────────────────────────────

  describe('5. Version bump invalidates prior acks', () => {
    it('admin bumps the version', async () => {
      const res = await request(httpServer(app)).post(`/admin/consent-notices/${notice.noticeId}/bump-version`).set('Authorization', `Bearer ${admin.accessToken}`).expect(201);
      notice = jsonBody<ConsentNotice>(res);
      expect(notice.version).toBe(2);
      evaluation.invalidateNoticeCache();
    });

    it('GET gated → 403 again (the v1 ack no longer satisfies v2)', async () => {
      await request(httpServer(app)).get(gatedUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${member.accessToken}`).expect(403);
    });

    it('re-acknowledging the new version → 204, then GET gated → 200', async () => {
      const dto: AcknowledgeConsentDTO = { noticeVersion: notice.version };
      await request(httpServer(app)).post(acknowledgeUrl(orgA.org.organizationId, notice.noticeId)).set('Authorization', `Bearer ${member.accessToken}`).send(dto).expect(204);
      await request(httpServer(app)).get(gatedUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${member.accessToken}`).expect(200);
    });

    it('two append-only, version-stamped ack rows exist for the user', async () => {
      const acks = await ds.getRepository(ConsentAcknowledgement).find({
        where: { noticeId: notice.noticeId, userId: member.user.userId },
        order: { createdAt: 'ASC' },
      });
      expect(acks).toHaveLength(2);
      expect(acks[0].noticeVersion).toBe(1);
      expect(acks[1].noticeVersion).toBe(2);
    });
  });

  // ─── 6. APP_WIDE ORG-mode notice ─────────────────────────────────────────

  describe('6. APP_WIDE ORG-mode notice', () => {
    it('admin creates + publishes the APP_WIDE/ORG/ONCE notice', async () => {
      const createDto: CreateConsentNoticeDTO = {
        key: `terms-of-service-e2e-${Date.now()}`,
        title: 'Updated Terms of Service',
        body: 'Please review the updated org-wide terms of service.',
        gateType: ConsentGateTypeENUM.APP_WIDE,
        ackMode: ConsentAckModeENUM.ORG,
        minAckRole: RoleENUM.ADMIN,
        targetRoles: [],
        frequency: ConsentFrequencyENUM.ONCE,
      };
      const createRes = await request(httpServer(app)).post('/admin/consent-notices').set('Authorization', `Bearer ${admin.accessToken}`).send(createDto).expect(201);
      appWideNotice = jsonBody<ConsentNotice>(createRes);
      createdNoticeIds.push(appWideNotice.noticeId);

      const publishRes = await request(httpServer(app)).post(`/admin/consent-notices/${appWideNotice.noticeId}/publish`).set('Authorization', `Bearer ${admin.accessToken}`).expect(201);
      appWideNotice = jsonBody<ConsentNotice>(publishRes);
      evaluation.invalidateNoticeCache();
    });

    it('MEMBER GET plain → 403 CONSENT_REQUIRED (APP_WIDE gates every org route)', async () => {
      const res = await request(httpServer(app)).get(plainUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${member.accessToken}`).expect(403);
      const body = jsonBody<{ code: string }>(res);
      expect(body.code).toBe('CONSENT_REQUIRED');
    });

    it('/auth/profile and an admin route are never blocked mid-flow', async () => {
      await request(httpServer(app)).get('/auth/profile').set('Authorization', `Bearer ${member.accessToken}`).expect(200);
      await request(httpServer(app)).get('/admin/consent-notices').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    });

    it('staff, who have no role in the org and cannot sign, are not blocked, impersonating or not (svc-045-01)', async () => {
      const staff = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.PLATFORM_IMPERSONATE]);
      const as = (method: 'get' | 'post', url: string) => request(httpServer(app))[method](url).set('Authorization', `Bearer ${staff.accessToken}`);
      try {
        const { roleId } = await ds.getRepository(Role).findOneByOrFail({ roleENUM: RoleENUM.PLATFORM_ADMIN });
        await ds.getRepository(RoleMembership).insert({ userId: staff.user.userId, roleId, isActive: true });
        await as('get', plainUrl(orgA.org.organizationId)).expect(200);
        await as('get', pendingUrl(orgA.org.organizationId)).expect(200, []);
        await as('post', '/platform/impersonate').send({ targetUserId: member.user.userId, targetOrgId: orgA.org.organizationId, reason: 'consent e2e (SUP-9004)' }).expect(201);
        await as('get', plainUrl(orgA.org.organizationId)).expect(200);
        await as('post', '/platform/impersonate/end').expect(204);
      } finally {
        await ds.query(`DELETE FROM impersonation_sessions WHERE "adminUserId" = $1`, [staff.user.userId]);
        await ds.getRepository(RoleMembership).delete({ userId: staff.user.userId });
        await deleteBootstrappedUser(ds, staff);
      }
    });

    it("MEMBER's pending shows canSign:false for the ORG-mode notice", async () => {
      const res = await request(httpServer(app)).get(pendingUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${member.accessToken}`).expect(200);
      const pending = jsonBody<PendingConsentNoticeDTO[]>(res);
      const mine = pending.find((p) => p.noticeId === appWideNotice.noticeId);
      expect(mine).toBeDefined();
      expect(mine?.canSign).toBe(false);
    });

    it('MEMBER acknowledge → 403 (role below minAckRole)', async () => {
      const dto: AcknowledgeConsentDTO = { noticeVersion: appWideNotice.version };
      await request(httpServer(app)).post(acknowledgeUrl(orgA.org.organizationId, appWideNotice.noticeId)).set('Authorization', `Bearer ${member.accessToken}`).send(dto).expect(403);
    });

    it('org ADMIN acknowledges → 204', async () => {
      const dto: AcknowledgeConsentDTO = { noticeVersion: appWideNotice.version };
      await request(httpServer(app)).post(acknowledgeUrl(orgA.org.organizationId, appWideNotice.noticeId)).set('Authorization', `Bearer ${orgAdmin.accessToken}`).send(dto).expect(204);
    });

    it('MEMBER GET plain → 200 (the ORG ack cleared the gate for everyone)', async () => {
      await request(httpServer(app)).get(plainUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${member.accessToken}`).expect(200);
    });
  });

  // ─── 7. Cross-org acknowledge is rejected ────────────────────────────────

  describe('7. Cross-org acknowledge is rejected', () => {
    it("a user with no membership in org A → 403 acknowledging against org A's orgId", async () => {
      const dto: AcknowledgeConsentDTO = { noticeVersion: appWideNotice.version };
      await request(httpServer(app)).post(acknowledgeUrl(orgA.org.organizationId, appWideNotice.noticeId)).set('Authorization', `Bearer ${otherOrgUser.accessToken}`).send(dto).expect(403);
    });
  });

  // ─── 8. Duplicate acknowledge is idempotent ──────────────────────────────

  describe('8. Duplicate acknowledge is idempotent', () => {
    it('org ADMIN acknowledges the same ONCE notice again → 204 (unique-index swallow)', async () => {
      const dto: AcknowledgeConsentDTO = { noticeVersion: appWideNotice.version };
      await request(httpServer(app)).post(acknowledgeUrl(orgA.org.organizationId, appWideNotice.noticeId)).set('Authorization', `Bearer ${orgAdmin.accessToken}`).send(dto).expect(204);
    });

    it('still exactly one org-ack row exists', async () => {
      const acks = await ds.getRepository(ConsentAcknowledgement).find({
        where: { noticeId: appWideNotice.noticeId, userId: IsNull() },
      });
      expect(acks).toHaveLength(1);
    });
  });
});
