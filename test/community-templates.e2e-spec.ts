import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import {
  ConsentNotice,
  Flow,
  FlowVersion,
  PermissionENUM,
  Role,
  RoleENUM,
  RoleMembership,
  Template,
  TemplateAttributionENUM,
  TemplateReportReasonENUM,
  TemplateReviewStatusENUM,
  TemplateScopeENUM,
  User,
  type AdminCommunityTemplateRowDTO,
  type CommunityTemplateDetailDTO,
  type CommunityTemplateListResponseDTO,
  type MyCommunityTemplateRowDTO,
  type TemplateReportRowDTO,
} from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { CommunityTemplateLlmScreen } from '../src/templates/services/communityTemplateLlmScreen.service.js';
import type { AdminCommunityTemplateDetailDTO } from '../src/templates/dto/communityTemplateReview.dto.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';
import { httpServer, jsonBody } from './helpers/http.js';

/**
 * Community Templates end-to-end suite (spec §8; community-templates plan
 * Task 10). Exercises real HTTP -> controller -> service -> Postgres for the
 * whole feature (Tasks 1-9): schema/migrations, the async event-driven scan
 * pipeline (+ deterministic reconciler), publisher endpoints, the cross-org
 * catalog, ratings/reports with 3-org auto-suspend, and the PLATFORM_ADMIN
 * review queue. AppModule boot itself is a correctness proof — it runs
 * RbacSeed against the migrated test DB and asserts the full route
 * table (AuthRouteAuditService), so a wiring mistake in any Task 1-9 file
 * fails this suite at `app.init()` before a single scenario runs.
 *
 * The scan is ASYNC (CommunityTemplateScanService.scan() is dispatched from
 * TemplateEventsController's @OnEvent(TEMPLATE_COMMUNITY_PUBLISHED) handler,
 * which KFEventEmitterV2.sendMessage() fires-and-forgets) — every scenario
 * that publishes polls GET .../community/mine until the row's
 * reviewStatus/pendingReviewStatus reaches the expected value, rather than
 * asserting synchronously against the publish response.
 *
 * The LLM screen (CommunityTemplateLlmScreen) is overridden with a jest.fn()
 * so scans are deterministic and no real LLM call is ever made. Default
 * behaviour is CLEAN; individual scenarios flip it with `mockResolvedValueOnce`
 * / `mockRejectedValueOnce` for exactly the one scan call they need to steer,
 * then it reverts to the CLEAN default for every later call.
 */

// ─── DIVERGENCES FROM THE BRIEF (see report for detail) ───────────────────
//
// 1. `waitForReviewStatus(agent, orgId, want, timeoutMs)` as sketched in the
//    brief has no templateId parameter, so it cannot identify which row in
//    the publisher's (multi-row) `mine` list to check. Implemented instead as
//    `pollMine(app, token, orgId, templateId, predicate, timeoutMs)` plus two
//    thin wrappers (`waitForReviewStatus` / `waitForPendingReviewStatus`) that
//    take the app + publisher token + templateId explicitly.
// 2. The brief suggests `addVertexToPublishedVersion` for the planted-secret
//    scenario, but that helper only appends a bare vertex (`{id, type,
//    data:{componentId}}`) — it cannot express a node carrying FLAT field
//    values (`node.data[fieldName]` siblings of `componentId`), which is what
//    `templateBlanking`/`communityTemplateScan.rules` actually inspect
//    (SVC-SEC-146/152 — there is NO `data.node.template` nesting). Used a local
//    `seedFlowWithNodes` helper instead (same shape as the existing
//    `test/templates.e2e-spec.ts`'s private helper of the same name).
// 3. `TEMPLATE_CREATE_ORG` (required to publish/publish-update/archive/list
//    "mine") is a v1 PLATFORM_ADMIN-only grant (see
//    `src/auth/seeds/rbacSeed.service.ts` GRANT_MATRIX — MEMBER/ADMIN/OWNER
//    intentionally do not hold it). `bootstrapTestUser` filters requested
//    perms against the target role's REAL seeded grants, so it cannot mint an
//    org-scoped user holding TEMPLATE_CREATE_ORG. The "publisher" identity is
//    instead a custom `bootstrapCommunityPublisher` helper below: a REAL
//    RoleMembership in org A (so it can sign the org's consent
//    acknowledgement — ConsentEvaluationService.acknowledge requires an
//    active org role) plus a platform-wide (organizationId: null) JWT entry
//    carrying TEMPLATE_CREATE_ORG (which `evaluateUserPermissions` applies to
//    every org's routes). This mirrors how `test/templates.e2e-spec.ts`
//    itself creates ORG-scope templates (via its own platformAdmin identity).

// ─── Response body shapes ───────────────────────────────────────────────────

// The publish/publish-update controller actions return `TemplateRowDTO`
// (`toTemplateRowDTO` — the LEGACY generic template mapper shared with
// PLATFORM/ORG scope, per communityTemplate.controller.ts's `@ApiOkResponse({
// type: TemplateRowDTO, ... })`), which structurally does NOT carry
// `reviewStatus`/`pendingReviewStatus`/`attribution` — those are
// community-specific fields only exposed via `mine`/the admin queue. Only
// `templateId` is usable from this response; the actual review-state
// transition must be observed by polling `mine`, not asserted here.
interface PublishBody {
  templateId: string;
}

interface ConsentRequiredBody {
  code: string;
  notices: Array<{ noticeId: string; key: string }>;
}

// ─── Custom publisher bootstrap (see divergence 3 above) ───────────────────

async function bootstrapCommunityPublisher(ds: DataSource, jwt: JwtService, organizationId: string): Promise<BootstrappedUser> {
  const userRepo = ds.getRepository(User);
  const roleRepo = ds.getRepository(Role);
  const memRepo = ds.getRepository(RoleMembership);

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const user = await userRepo.save(
    userRepo.create({
      emailOrUserName: `e2e-publisher-${stamp}@e2e.test`,
      name: `e2e-publisher-${stamp}`,
      isAccountActive: true,
      tokenVersion: 1,
    }),
  );

  // RBAC seeder runs OnApplicationBootstrap so the role exists by the time
  // AppModule is up (same assumption authBootstrap.ts's bootstrapTestUser makes).
  const adminRole = await roleRepo.findOneOrFail({ where: { roleENUM: RoleENUM.ADMIN } });
  const membership = await memRepo.save(
    memRepo.create({
      userId: user.userId,
      organizationId,
      roleId: adminRole.roleId,
      isActive: true,
    }),
  );

  // Two userPermissions entries: a real org-scoped one (empty — its only job
  // is to give this identity an active RoleMembership so ConsentEvaluationService
  // .acknowledge()'s "caller must be an active org member" check passes) and a
  // platform-wide (organizationId: null) one carrying TEMPLATE_CREATE_ORG,
  // which evaluateUserPermissions applies to every org's routes regardless of
  // the path's :orgId (see permission-evaluator.ts).
  const accessToken = jwt.sign(
    {
      sub: user.userId,
      username: user.emailOrUserName,
      tokenVersion: user.tokenVersion,
      userPermissions: [
        { organizationId, permissions: [] },
        // With FLOW_EDIT, as the only seeded role that has the other one: without it every hidden value stays out (svc-948-01).
        { organizationId: null, permissions: [PermissionENUM.TEMPLATE_CREATE_ORG, PermissionENUM.FLOW_EDIT] },
      ],
    },
    {
      secret: process.env.JWT_ACCESS_SECRET,
      expiresIn: '15m',
    },
  );

  return { user, roleMembershipId: membership.roleMembershipId, accessToken };
}

// ─── Flow seeding with arbitrary node template config (see divergence 2) ───

// FLAT component node (SVC-SEC-146/152): field values are siblings of
// `componentId` on `node.data`. `e2e.test_component` has no manifest, so the
// blanker classifies purely by the CONTENT heuristic (a secret-shaped value is
// deleted; everything else is kept unless the client opts it in).
function makeFlatNode(nodeId: string, fields: Record<string, unknown>): unknown {
  return {
    id: nodeId,
    type: 'component',
    position: { x: 0, y: 0 },
    data: { componentId: 'e2e.test_component', ...fields },
  };
}

async function seedFlowWithNodes(ds: DataSource, organizationId: string, nodes: unknown[]): Promise<Flow> {
  const flow = await ds.getRepository(Flow).save(
    ds.getRepository(Flow).create({
      organizationId,
      name: `e2e-community-src-flow-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      isActive: true,
    }),
  );
  // Mint a DEDICATED seed user rather than reusing "any" existing one
  // (test/templates.e2e-spec.ts's identically-named helper does the latter,
  // which is unsafe here — picking one of OUR own bootstrapped identities via
  // findOne({where:{}}) would leave a dangling FlowVersion.createdByUserId FK
  // once afterAll deletes that identity. Mirrors seedOrgAndFlow's own
  // documented rationale in seedFixtures.ts: "Always mint a dedicated seed
  // user that the same suite owns" — `seed-%@e2e.test` users are intentionally
  // never explicitly deleted (see deleteSeededOrg's doc comment).
  const seedUser = await ds.getRepository(User).save(
    ds.getRepository(User).create({
      emailOrUserName: `seed-community-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@e2e.test`,
      name: `seed-community-flow-author`,
      isAccountActive: true,
      tokenVersion: 1,
    }),
  );
  const v1 = await ds.getRepository(FlowVersion).save(
    ds.getRepository(FlowVersion).create({
      organizationId,
      flowId: flow.flowId,
      versionNumber: 1,
      data: { nodes: nodes as never, edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      publishedAt: new Date(),
      createdByUserId: seedUser.userId,
    }),
  );
  await ds.getRepository(Flow).update({ flowId: flow.flowId }, { publishedVersionId: v1.flowVersionId, draftVersionId: v1.flowVersionId });
  flow.publishedVersionId = v1.flowVersionId;
  flow.draftVersionId = v1.flowVersionId;
  return flow;
}

// ─── Async-scan poll helper (see divergence 1) ──────────────────────────────

async function pollMine(app: INestApplication, publisherToken: string, orgId: string, templateId: string, predicate: (row: MyCommunityTemplateRowDTO) => boolean, timeoutMs = 5000): Promise<MyCommunityTemplateRowDTO> {
  const start = Date.now();
  let last: MyCommunityTemplateRowDTO | undefined;
  while (Date.now() - start < timeoutMs) {
    const res = await request(httpServer(app)).get(`/organizations/${orgId}/templates/community/mine`).set('Authorization', `Bearer ${publisherToken}`).expect(200);
    const rows = jsonBody<MyCommunityTemplateRowDTO[]>(res);
    last = rows.find((r) => r.templateId === templateId);
    if (last && predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`pollMine timed out after ${timeoutMs}ms waiting for template ${templateId}. Last seen: ${JSON.stringify(last)}`);
}

async function waitForReviewStatus(app: INestApplication, publisherToken: string, orgId: string, templateId: string, want: TemplateReviewStatusENUM, timeoutMs = 5000): Promise<MyCommunityTemplateRowDTO> {
  return pollMine(app, publisherToken, orgId, templateId, (r) => r.reviewStatus === want, timeoutMs);
}

async function waitForPendingReviewStatus(app: INestApplication, publisherToken: string, orgId: string, templateId: string, want: TemplateReviewStatusENUM | null, timeoutMs = 5000): Promise<MyCommunityTemplateRowDTO> {
  return pollMine(app, publisherToken, orgId, templateId, (r) => r.pendingReviewStatus === want, timeoutMs);
}

// ─── Test suite ──────────────────────────────────────────────────────────────

describe('Community Templates (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let llmScreen: { screen: jest.Mock };

  let orgA: SeededFixture; // publisher org
  let orgB: SeededFixture; // consumer org
  let orgC: SeededFixture; // third org, report-threshold only

  let publisherA: BootstrappedUser; // org A, TEMPLATE_CREATE_ORG (platform-wide grant) + real org-A membership
  let reviewAdmin: BootstrappedUser; // platform-wide, PLATFORM_ADMIN only — /admin/templates/review

  let memberA: BootstrappedUser;
  let memberA2: BootstrappedUser;
  let memberA3: BootstrappedUser;
  let memberB: BootstrappedUser;
  let memberC: BootstrappedUser;

  let notice: ConsentNotice; // the Task-3-seeded 'community-templates-disclaimer'

  // Extra fixtures created directly against the DataSource (not via a
  // controller — see individual scenarios for why), cleaned up in afterAll.
  const extraFlowIds: string[] = [];
  let platformTemplateId: string;

  // Cross-scenario shared fixtures — populated by the scenario that creates
  // them, read (never mutated) by later scenarios. See each scenario's doc
  // comment above for why sharing is safe here.
  let primaryLiveTemplateId: string; // scenario 2 -> reused by 6, 9, 10
  let reportSuspendedTemplateId: string; // scenario 7 -> reused by 8

  const communityUrl = (orgId: string, suffix = ''): string => `/organizations/${orgId}/templates/community${suffix}`;
  const acknowledgeUrl = (orgId: string): string => `/organizations/${orgId}/consent/${notice.noticeId}/acknowledge`;

  async function ack(orgId: string, accessToken: string): Promise<void> {
    await request(httpServer(app)).post(acknowledgeUrl(orgId)).set('Authorization', `Bearer ${accessToken}`).send({ noticeVersion: notice.version }).expect(204);
  }

  async function publishClean(publisherToken: string, orgId: string, sourceFlowId: string, name: string, attribution: TemplateAttributionENUM = TemplateAttributionENUM.ORG_NAME): Promise<string> {
    const res = await request(httpServer(app)).post(communityUrl(orgId)).set('Authorization', `Bearer ${publisherToken}`).send({ sourceFlowId, name, attribution }).expect(201);
    const templateId = jsonBody<PublishBody>(res).templateId;
    await waitForReviewStatus(app, publisherToken, orgId, templateId, TemplateReviewStatusENUM.LIVE);
    return templateId;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CommunityTemplateLlmScreen)
      .useValue({ screen: jest.fn().mockResolvedValue({ outcome: 'CLEAN', findings: [] }) })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    llmScreen = moduleRef.get(CommunityTemplateLlmScreen);

    notice = await ds.getRepository(ConsentNotice).findOneOrFail({ where: { key: 'community-templates-disclaimer' } });
    expect(notice.version).toBe(1);

    orgA = await seedOrgAndFlow(ds);
    orgB = await seedOrgAndFlow(ds);
    orgC = await seedOrgAndFlow(ds);

    publisherA = await bootstrapCommunityPublisher(ds, jwt, orgA.org.organizationId);
    reviewAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);

    memberA = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [], RoleENUM.MEMBER);
    memberA2 = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [], RoleENUM.MEMBER);
    memberA3 = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [], RoleENUM.MEMBER);
    memberB = await bootstrapTestUser(ds, orgB.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.MEMBER);
    memberC = await bootstrapTestUser(ds, orgC.org.organizationId, jwt, [], RoleENUM.MEMBER);

    // Direct-DB PLATFORM-scope template fixture for the install-counter
    // negative case (Task 9's scenario "creating a flow from a PLATFORM
    // template does not touch it") — inserted directly rather than via the
    // legacy /templates controller (already covered by templates.e2e-spec.ts;
    // exercising it again here would just add an unrelated permission-setup
    // burden to this suite).
    const platformTemplate = await ds.getRepository(Template).save(
      ds.getRepository(Template).create({
        scope: TemplateScopeENUM.PLATFORM,
        organizationId: null,
        name: `e2e-community-platform-fixture-${Date.now()}`,
        nodes: [],
        edges: [],
      }),
    );
    platformTemplateId = platformTemplate.templateId;
  }, 60_000);

  afterAll(async () => {
    // Guard against a beforeAll failure (e.g. AppModule boot threw before `ds`
    // was assigned) — without this, every describe's afterAll would also
    // throw here, burying the real (beforeAll) error under a wall of
    // "Cannot read properties of undefined" secondary failures.
    if (!ds) {
      await app?.close();
      return;
    }
    for (const flowId of extraFlowIds) {
      await ds
        .getRepository(Flow)
        .update({ flowId }, { publishedVersionId: null, draftVersionId: null })
        .catch(() => undefined);
      await ds
        .getRepository(FlowVersion)
        .delete({ flowId })
        .catch(() => undefined);
      await ds
        .getRepository(Flow)
        .delete({ flowId })
        .catch(() => undefined);
    }
    // deleteSeededOrg MUST run BEFORE deleteBootstrappedUser: scenario 9
    // (install counter) creates a real flow via POST /organizations/:orgId/flows
    // as memberB, which stamps FlowVersion.createdByUserId = memberB.userId (a
    // non-nullable FK with no ON DELETE behavior). deleteSeededOrg deletes every
    // Flow/FlowVersion row scoped to that organizationId (not just the
    // originally-seeded one), clearing that FK before we try to delete the user
    // row. deleteSeededOrg also deletes each org's RoleMembership rows, which
    // makes deleteBootstrappedUser's own RoleMembership delete (by id) a no-op
    // afterward — not an error, just redundant.
    // deleteSeededOrg cascades templates/reports/ratings owned by each org
    // (Template.organizationId is ON DELETE CASCADE — see template.entity.ts).
    // Org B goes first: its flows from scenario 9 refer to org A's template and to
    // the platform template, and a template in use cannot be deleted. Should this
    // fail, `app` stays open and its timers break the files that run next.
    await deleteSeededOrg(ds, orgB.org.organizationId);
    await deleteSeededOrg(ds, orgA.org.organizationId);
    await deleteSeededOrg(ds, orgC.org.organizationId);
    await ds.getRepository(Template).delete({ templateId: platformTemplateId });
    await deleteBootstrappedUser(ds, publisherA);
    await deleteBootstrappedUser(ds, reviewAdmin);
    await deleteBootstrappedUser(ds, memberA);
    await deleteBootstrappedUser(ds, memberA2);
    await deleteBootstrappedUser(ds, memberA3);
    await deleteBootstrappedUser(ds, memberB);
    await deleteBootstrappedUser(ds, memberC);
    await app.close();
  });

  afterEach(() => {
    // jest.clearAllMocks() only clears call/instance/result history — it does
    // NOT remove an implementation set via mockResolvedValue/mockImplementation
    // (that requires mockReset), so the CLEAN default set at module-creation
    // time already survives this call unmodified. Re-asserting it here is
    // belt-and-braces against a future scenario reaching for mockReset()
    // directly and leaving the suite without a default.
    jest.clearAllMocks();
    llmScreen.screen.mockResolvedValue({ outcome: 'CLEAN', findings: [] });
  });

  // ─── 1. Consent gate (spec §8.5) ──────────────────────────────────────────

  describe('1. Consent gate', () => {
    it('memberA GET community list before ack -> 403 CONSENT_REQUIRED naming the disclaimer notice', async () => {
      const res = await request(httpServer(app)).get(communityUrl(orgA.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberA.accessToken}`).expect(403);
      const body = jsonBody<ConsentRequiredBody>(res);
      expect(body.code).toBe('CONSENT_REQUIRED');
      expect(body.notices[0].key).toBe('community-templates-disclaimer');
    });

    it('memberA acknowledges -> 204, then GET community list -> 200', async () => {
      await ack(orgA.org.organizationId, memberA.accessToken);
      await request(httpServer(app)).get(communityUrl(orgA.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberA.accessToken}`).expect(200);
    });

    it('acks every other bootstrapped identity once so later scenarios are never consent-blocked (EVERY_TIME TTL is 24h, one ack covers the suite)', async () => {
      await ack(orgA.org.organizationId, publisherA.accessToken);
      await ack(orgA.org.organizationId, memberA2.accessToken);
      await ack(orgA.org.organizationId, memberA3.accessToken);
      await ack(orgB.org.organizationId, memberB.accessToken);
      await ack(orgC.org.organizationId, memberC.accessToken);
      // reviewAdmin only ever calls /admin/templates/review/*, which has no
      // :orgId and so is never consent-gated (ConsentGuard skips the whole
      // assertion when request.params.orgId is absent) — no ack needed.
    });
  });

  // ─── 2. Publish -> clean scan -> LIVE ─────────────────────────────────────

  describe('2. Publish -> clean scan -> LIVE', () => {
    let templateId: string;

    it('publish returns 201, then the async scan clears it to LIVE', async () => {
      const res = await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId))
        .set('Authorization', `Bearer ${publisherA.accessToken}`)
        .send({ sourceFlowId: orgA.flow.flowId, name: `e2e-primary-live-${Date.now()}`, attribution: TemplateAttributionENUM.ORG_NAME })
        .expect(201);
      const body = jsonBody<PublishBody>(res);
      templateId = body.templateId;
      expect(body.templateId).toMatch(/^[0-9a-f-]{36}$/);
      // The publish response body is TemplateRowDTO (the legacy generic
      // template mapper — see PublishBody's doc comment above), which does
      // NOT carry reviewStatus. The row starts SCANNING at insert time
      // (CommunityTemplateService.publish), but asserting that transient
      // state here would be racy anyway — the fire-and-forget scan can
      // complete before this response even returns. The meaningful
      // assertion is the eventual-consistency poll below.
      const row = await waitForReviewStatus(app, publisherA.accessToken, orgA.org.organizationId, templateId, TemplateReviewStatusENUM.LIVE);
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
      // Reused (read-only) by scenarios 6 (ORG_NAME attribution), 9 (install
      // counter), and 10 (rating) — avoids ~3 redundant publish+poll round trips.
      primaryLiveTemplateId = templateId;
    });

    it('org B (post-ack) sees it in the community catalog; approvedAt is set', async () => {
      const res = await request(httpServer(app)).get(communityUrl(orgB.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberB.accessToken}`).expect(200);
      const listBody = jsonBody<CommunityTemplateListResponseDTO>(res);
      const row = listBody.items.find((r) => r.templateId === templateId);
      expect(row).toBeDefined();
      expect(row?.approvedAt).not.toBeNull();
    });

    it('an update that takes the name of another own template is refused with a 409 (svc-107-04)', async () => {
      const send = (path: string, name: string) =>
        request(httpServer(app)).post(communityUrl(orgA.org.organizationId, path)).set('Authorization', `Bearer ${publisherA.accessToken}`).send({ sourceFlowId: orgA.flow.flowId, name, attribution: TemplateAttributionENUM.ANONYMOUS });
      const name = `e2e-namesake-${Date.now()}`;
      const other = jsonBody<PublishBody>(await send('', name).expect(201));
      await waitForReviewStatus(app, publisherA.accessToken, orgA.org.organizationId, other.templateId, TemplateReviewStatusENUM.LIVE);
      await send(`/${templateId}/publish-update`, name.toUpperCase()).expect(409);
      await send(`/${other.templateId}/publish-update`, name.toUpperCase()).expect((res) => expect(res.status).toBeLessThan(300));
    });
  });

  // ─── 3. Planted-secret belt+braces (spec §8.2) ────────────────────────────

  describe('3. Planted-secret belt+braces', () => {
    // BELT: a secret-shaped field value → server-authoritatively blanked
    // (deleted) at publish by the content heuristic.
    const secretInputValue = 'sk-ant-api03-' + 'A1b2C3d4'.repeat(6);
    // BRACES: a secret GLUED next to a `{{...}}` template expression. On the RAW
    // value `looksLikeSecret` is false (space + braces defeat the anchored
    // patterns), so the blanker leaves it in place — but SVC-SEC-166 strips the
    // expression and scans the residual, so the deterministic scan still catches
    // it. This is exactly the kill-chain shape SEC-166 closes.
    // It has no form of its own: one that has is blanked wherever it stands in a text (svc-955-01).
    const plainFieldSecret = 'Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8';
    const gluedSecretWithForm = 'sk-ant-api03-' + 'Z9x8C7v6'.repeat(6);
    let leakyFlow: Flow;
    let leakyTemplateId: string;

    beforeAll(async () => {
      leakyFlow = await seedFlowWithNodes(ds, orgA.org.organizationId, [
        makeFlatNode('n1', {
          apiKey: secretInputValue,
          plainNote: `{{trigger.id}} ${plainFieldSecret}`,
          otherNote: `{{trigger.id}} ${gluedSecretWithForm}`,
        }),
      ]);
      extraFlowIds.push(leakyFlow.flowId);
    });

    it('secret-shaped field is auto-blanked; a secret glued to a {{expr}} survives blanking and is caught by the deterministic scan -> PENDING_REVIEW, never LIVE', async () => {
      const res = await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId))
        .set('Authorization', `Bearer ${publisherA.accessToken}`)
        .send({ sourceFlowId: leakyFlow.flowId, name: `e2e-leaky-${Date.now()}`, attribution: TemplateAttributionENUM.ANONYMOUS, blankedFields: [] })
        .expect(201);
      leakyTemplateId = jsonBody<PublishBody>(res).templateId;

      const row = await waitForReviewStatus(app, publisherA.accessToken, orgA.org.organizationId, leakyTemplateId, TemplateReviewStatusENUM.PENDING_REVIEW);
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);

      // (a) never hit LIVE — asserted by the poll target itself (PENDING_REVIEW,
      // not LIVE) plus a settle check that it does NOT flip to LIVE afterward.
      await new Promise((r) => setTimeout(r, 250));
      const settled = await ds.getRepository(Template).findOneOrFail({ where: { templateId: leakyTemplateId } });
      expect(settled.reviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);

      // (b) stored nodes jsonb contains NO trace of the FIRST (auto-blanked) secret.
      const stored = JSON.stringify(settled.nodes);
      expect(stored).not.toContain(secretInputValue);
      expect(stored).not.toContain(gluedSecretWithForm);
      // The plain-field secret DOES remain in storage (that's the whole point
      // of "braces" catching it via the scan rather than blanking) — the scan
      // findings should reference it via the deterministic secret_shaped_value code.
      expect(stored).toContain(plainFieldSecret);
      expect(settled.scanVerdict?.findings.some((f) => f.code === 'secret_shaped_value')).toBe(true);

      // (c) org B's catalog list does not contain the PENDING_REVIEW row.
      const listRes = await request(httpServer(app)).get(communityUrl(orgB.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberB.accessToken}`).expect(200);
      const items = jsonBody<CommunityTemplateListResponseDTO>(listRes).items;
      expect(items.some((i) => i.templateId === leakyTemplateId)).toBe(false);
    });

    it('a copy with the plain field also blanked -> LIVE; detail JSON contains neither secret', async () => {
      const res = await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId))
        .set('Authorization', `Bearer ${publisherA.accessToken}`)
        .send({
          sourceFlowId: leakyFlow.flowId,
          name: `e2e-clean-copy-${Date.now()}`,
          attribution: TemplateAttributionENUM.ANONYMOUS,
          blankedFields: [{ nodeId: 'n1', fieldName: 'plainNote' }],
        })
        .expect(201);
      const cleanTemplateId = jsonBody<PublishBody>(res).templateId;

      const row = await waitForReviewStatus(app, publisherA.accessToken, orgA.org.organizationId, cleanTemplateId, TemplateReviewStatusENUM.LIVE);
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);

      const detailRes = await request(httpServer(app))
        .get(communityUrl(orgB.org.organizationId, `/${cleanTemplateId}`))
        .set('Authorization', `Bearer ${memberB.accessToken}`)
        .expect(200);
      const detailJson = JSON.stringify(jsonBody<CommunityTemplateDetailDTO>(detailRes));
      expect(detailJson).not.toContain(secretInputValue);
      expect(detailJson).not.toContain(plainFieldSecret);
    });
  });

  // ─── 4. Scanner-failure fail-closed (spec §8.1) ───────────────────────────

  describe('4. Scanner-failure fail-closed', () => {
    it('LLM screen throws -> publish still resolves to PENDING_REVIEW, never LIVE', async () => {
      llmScreen.screen.mockRejectedValueOnce(new Error('llm down'));

      const res = await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId))
        .set('Authorization', `Bearer ${publisherA.accessToken}`)
        .send({ sourceFlowId: orgA.flow.flowId, name: `e2e-scanner-fail-${Date.now()}`, attribution: TemplateAttributionENUM.ORG_NAME })
        .expect(201);
      const templateId = jsonBody<PublishBody>(res).templateId;

      const row = await waitForReviewStatus(app, publisherA.accessToken, orgA.org.organizationId, templateId, TemplateReviewStatusENUM.PENDING_REVIEW);
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
    });
  });

  // ─── 5. Cross-org visibility (spec §8.4) ──────────────────────────────────

  describe('5. Cross-org visibility', () => {
    let liveId: string;
    let pendingId: string;
    let rejectedId: string;
    let suspendedId: string;

    beforeAll(async () => {
      liveId = await publishClean(publisherA.accessToken, orgA.org.organizationId, orgA.flow.flowId, `e2e-vis-live-${Date.now()}`);

      llmScreen.screen.mockResolvedValueOnce({ outcome: 'FLAGGED', findings: [{ code: 'llm_flag', detail: 'vis-pending' }] });
      const pendingRes = await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId))
        .set('Authorization', `Bearer ${publisherA.accessToken}`)
        .send({ sourceFlowId: orgA.flow.flowId, name: `e2e-vis-pending-${Date.now()}`, attribution: TemplateAttributionENUM.ORG_NAME })
        .expect(201);
      pendingId = jsonBody<PublishBody>(pendingRes).templateId;
      await waitForReviewStatus(app, publisherA.accessToken, orgA.org.organizationId, pendingId, TemplateReviewStatusENUM.PENDING_REVIEW);

      llmScreen.screen.mockResolvedValueOnce({ outcome: 'FLAGGED', findings: [{ code: 'llm_flag', detail: 'vis-rejected' }] });
      const rejectRes = await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId))
        .set('Authorization', `Bearer ${publisherA.accessToken}`)
        .send({ sourceFlowId: orgA.flow.flowId, name: `e2e-vis-rejected-${Date.now()}`, attribution: TemplateAttributionENUM.ORG_NAME })
        .expect(201);
      rejectedId = jsonBody<PublishBody>(rejectRes).templateId;
      await waitForReviewStatus(app, publisherA.accessToken, orgA.org.organizationId, rejectedId, TemplateReviewStatusENUM.PENDING_REVIEW);
      await request(httpServer(app)).post(`/admin/templates/review/${rejectedId}/reject`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).send({ reason: 'visibility fixture reject' }).expect(201);

      suspendedId = await publishClean(publisherA.accessToken, orgA.org.organizationId, orgA.flow.flowId, `e2e-vis-suspended-${Date.now()}`);
      await request(httpServer(app)).post(`/admin/templates/review/${suspendedId}/suspend`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(201);
    });

    it('org B sees the LIVE row; does not see PENDING_REVIEW/REJECTED/SUSPENDED', async () => {
      const res = await request(httpServer(app)).get(communityUrl(orgB.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberB.accessToken}`).expect(200);
      const ids = jsonBody<CommunityTemplateListResponseDTO>(res).items.map((i) => i.templateId);
      expect(ids).toContain(liveId);
      expect(ids).not.toContain(pendingId);
      expect(ids).not.toContain(rejectedId);
      expect(ids).not.toContain(suspendedId);
    });

    it('org B GET detail on each non-LIVE id -> 404', async () => {
      for (const id of [pendingId, rejectedId, suspendedId]) {
        await request(httpServer(app))
          .get(communityUrl(orgB.org.organizationId, `/${id}`))
          .set('Authorization', `Bearer ${memberB.accessToken}`)
          .expect(404);
      }
    });

    it("org A's mine shows all four rows in their respective statuses", async () => {
      const res = await request(httpServer(app)).get(communityUrl(orgA.org.organizationId, '/mine')).set('Authorization', `Bearer ${publisherA.accessToken}`).expect(200);
      const rows = jsonBody<MyCommunityTemplateRowDTO[]>(res);
      const byId = new Map(rows.map((r) => [r.templateId, r]));
      expect(byId.get(liveId)?.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
      expect(byId.get(pendingId)?.reviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
      expect(byId.get(rejectedId)?.reviewStatus).toBe(TemplateReviewStatusENUM.REJECTED);
      expect(byId.get(suspendedId)?.reviewStatus).toBe(TemplateReviewStatusENUM.SUSPENDED);
    });
  });

  // ─── 6. Attribution anonymity (spec §8.6) ─────────────────────────────────

  describe('6. Attribution anonymity', () => {
    it('ANONYMOUS publish -> org B list+detail JSON carries no org name/UUID/publisherUserId', async () => {
      const anonId = await publishClean(publisherA.accessToken, orgA.org.organizationId, orgA.flow.flowId, `e2e-anon-${Date.now()}`, TemplateAttributionENUM.ANONYMOUS);

      // Scoped to just the ANONYMOUS row's own JSON, NOT the whole catalog
      // response — by this point in the suite org A also has OTHER LIVE
      // ORG_NAME-attributed rows (scenarios 2 and 5), whose attributionLabel
      // legitimately equals orgA.org.name. Asserting over the full list would
      // false-fail on THOSE rows' correct (non-anonymous) attribution.
      const listRes = await request(httpServer(app)).get(communityUrl(orgB.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberB.accessToken}`).expect(200);
      const anonRow = jsonBody<CommunityTemplateListResponseDTO>(listRes).items.find((i) => i.templateId === anonId);
      expect(anonRow).toBeDefined();
      expect(anonRow?.attributionLabel).toBeNull();
      const anonRowJson = JSON.stringify(anonRow);
      expect(anonRowJson).not.toContain(orgA.org.name);
      expect(anonRowJson).not.toContain(orgA.org.organizationId);
      expect(anonRowJson).not.toContain(publisherA.user.userId);

      const detailRes = await request(httpServer(app))
        .get(communityUrl(orgB.org.organizationId, `/${anonId}`))
        .set('Authorization', `Bearer ${memberB.accessToken}`)
        .expect(200);
      const detailJson = JSON.stringify(jsonBody<CommunityTemplateDetailDTO>(detailRes));
      expect(detailJson).not.toContain(orgA.org.name);
      expect(detailJson).not.toContain(orgA.org.organizationId);
      expect(detailJson).not.toContain(publisherA.user.userId);
    });

    it('ORG_NAME publish (scenario 2 row) -> attributionLabel equals the publishing org name', async () => {
      const res = await request(httpServer(app)).get(communityUrl(orgB.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberB.accessToken}`).expect(200);
      const row = jsonBody<CommunityTemplateListResponseDTO>(res).items.find((i) => i.templateId === primaryLiveTemplateId);
      expect(row?.attributionLabel).toBe(orgA.org.name);
    });
  });

  // ─── 7. Report threshold (spec §8.3) ──────────────────────────────────────

  describe('7. Report threshold', () => {
    let distinctOrgTemplateId: string;
    let sameOrgTemplateId: string;

    beforeAll(async () => {
      distinctOrgTemplateId = await publishClean(publisherA.accessToken, orgA.org.organizationId, orgA.flow.flowId, `e2e-report-distinct-${Date.now()}`);
      sameOrgTemplateId = await publishClean(publisherA.accessToken, orgA.org.organizationId, orgA.flow.flowId, `e2e-report-sameorg-${Date.now()}`);
    });

    it('duplicate open report by the same user -> 409', async () => {
      await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId, `/${distinctOrgTemplateId}/report`))
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .send({ reason: TemplateReportReasonENUM.MALICIOUS })
        .expect(201);

      await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId, `/${distinctOrgTemplateId}/report`))
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .send({ reason: TemplateReportReasonENUM.OTHER })
        .expect(409);
    });

    it('3 reports from 3 DISTINCT orgs -> SUSPENDED + hidden from the catalog', async () => {
      await request(httpServer(app))
        .post(communityUrl(orgB.org.organizationId, `/${distinctOrgTemplateId}/report`))
        .set('Authorization', `Bearer ${memberB.accessToken}`)
        .send({ reason: TemplateReportReasonENUM.BROKEN })
        .expect(201);
      await request(httpServer(app))
        .post(communityUrl(orgC.org.organizationId, `/${distinctOrgTemplateId}/report`))
        .set('Authorization', `Bearer ${memberC.accessToken}`)
        .send({ reason: TemplateReportReasonENUM.INAPPROPRIATE })
        .expect(201);

      const row = await ds.getRepository(Template).findOneOrFail({ where: { templateId: distinctOrgTemplateId } });
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.SUSPENDED);

      // Set BEFORE the catalog-list call below so scenario 8's reuse of this
      // fixture doesn't cascade-fail if that call throws (see the known
      // listCommunity bug noted at the top of this file / in the task report).
      // Reused (read-only) by scenario 8's "resolve a report -> openReportOrgCount
      // drops" step — needs a SUSPENDED row with open reports that is actually
      // visible in the admin queue (a LIVE row with reports that hasn't crossed
      // the suspend threshold never appears there).
      reportSuspendedTemplateId = distinctOrgTemplateId;

      const listRes = await request(httpServer(app)).get(communityUrl(orgB.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberB.accessToken}`).expect(200);
      expect(jsonBody<CommunityTemplateListResponseDTO>(listRes).items.some((i) => i.templateId === distinctOrgTemplateId)).toBe(false);
    });

    it('3 reports from ONE org -> stays LIVE', async () => {
      await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId, `/${sameOrgTemplateId}/report`))
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .send({ reason: TemplateReportReasonENUM.OTHER })
        .expect(201);
      await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId, `/${sameOrgTemplateId}/report`))
        .set('Authorization', `Bearer ${memberA2.accessToken}`)
        .send({ reason: TemplateReportReasonENUM.OTHER })
        .expect(201);
      await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId, `/${sameOrgTemplateId}/report`))
        .set('Authorization', `Bearer ${memberA3.accessToken}`)
        .send({ reason: TemplateReportReasonENUM.OTHER })
        .expect(201);

      const row = await ds.getRepository(Template).findOneOrFail({ where: { templateId: sameOrgTemplateId } });
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
    });
  });

  // ─── 8. Review-queue lifecycle ────────────────────────────────────────────

  describe('8. Review-queue lifecycle', () => {
    let pendingId: string;
    let suspendedId: string;
    let rejectId: string;

    beforeAll(async () => {
      llmScreen.screen.mockResolvedValueOnce({ outcome: 'FLAGGED', findings: [{ code: 'llm_flag', detail: 'queue-pending' }] });
      const pendingRes = await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId))
        .set('Authorization', `Bearer ${publisherA.accessToken}`)
        .send({ sourceFlowId: orgA.flow.flowId, name: `e2e-queue-pending-${Date.now()}`, attribution: TemplateAttributionENUM.ORG_NAME })
        .expect(201);
      pendingId = jsonBody<PublishBody>(pendingRes).templateId;
      await waitForReviewStatus(app, publisherA.accessToken, orgA.org.organizationId, pendingId, TemplateReviewStatusENUM.PENDING_REVIEW);

      suspendedId = await publishClean(publisherA.accessToken, orgA.org.organizationId, orgA.flow.flowId, `e2e-queue-suspended-${Date.now()}`);
      await request(httpServer(app)).post(`/admin/templates/review/${suspendedId}/suspend`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(201);

      llmScreen.screen.mockResolvedValueOnce({ outcome: 'FLAGGED', findings: [{ code: 'llm_flag', detail: 'queue-reject' }] });
      const rejectRes = await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId))
        .set('Authorization', `Bearer ${publisherA.accessToken}`)
        .send({ sourceFlowId: orgA.flow.flowId, name: `e2e-queue-reject-${Date.now()}`, attribution: TemplateAttributionENUM.ORG_NAME })
        .expect(201);
      rejectId = jsonBody<PublishBody>(rejectRes).templateId;
      await waitForReviewStatus(app, publisherA.accessToken, orgA.org.organizationId, rejectId, TemplateReviewStatusENUM.PENDING_REVIEW);
    });

    it('admin queue lists PENDING_REVIEW + SUSPENDED rows with scanVerdict present', async () => {
      const res = await request(httpServer(app)).get('/admin/templates/review').set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(200);
      const rows = jsonBody<AdminCommunityTemplateRowDTO[]>(res);
      const byId = new Map(rows.map((r) => [r.templateId, r]));

      expect(byId.get(pendingId)?.reviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
      expect(byId.get(pendingId)?.scanVerdict).not.toBeNull();
      expect(byId.get(suspendedId)?.reviewStatus).toBe(TemplateReviewStatusENUM.SUSPENDED);
      expect(byId.get(reportSuspendedTemplateId)?.reviewStatus).toBe(TemplateReviewStatusENUM.SUSPENDED);
      expect(byId.get(reportSuspendedTemplateId)?.openReportOrgCount).toBe(3);
    });

    it('approve -> LIVE, visible to org B', async () => {
      // svc-107-02: the moderator opens the content, then approves exactly that.
      await request(httpServer(app)).get(`/admin/templates/review/${pendingId}`).set('Authorization', `Bearer ${publisherA.accessToken}`).expect(403);
      const detail = await request(httpServer(app)).get(`/admin/templates/review/${pendingId}`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(200);
      const { current, staged, contentVersion } = jsonBody<AdminCommunityTemplateDetailDTO>(detail);
      expect(Array.isArray(current.nodes)).toBe(true);
      expect(staged).toBeNull();
      const approve = (version: string) => request(httpServer(app)).post(`/admin/templates/review/${pendingId}/approve`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).send({ contentVersion: version });
      await approve('0'.repeat(64)).expect(409);
      const res = await approve(contentVersion).expect(201);
      expect(jsonBody<Template>(res).reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);

      const listRes = await request(httpServer(app)).get(communityUrl(orgB.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberB.accessToken}`).expect(200);
      expect(jsonBody<CommunityTemplateListResponseDTO>(listRes).items.some((i) => i.templateId === pendingId)).toBe(true);
    });

    it("reject with reason -> publisher's mine shows REJECTED + reviewNote", async () => {
      const reason = 'queue-lifecycle rejection reason';
      // The icon and gradient are shown in the catalog, so the moderator sees them too.
      const icon = 'rocket';
      await ds.getRepository(Template).update({ templateId: rejectId }, { icon, gradient: '2' });
      const detail = await request(httpServer(app)).get(`/admin/templates/review/${rejectId}`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(200);
      const { contentVersion, ...shown } = jsonBody<AdminCommunityTemplateDetailDTO>(detail);
      expect(shown).toMatchObject({ icon, gradient: '2' });
      const reject = (version: string) => request(httpServer(app)).post(`/admin/templates/review/${rejectId}/reject`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).send({ reason, contentVersion: version });
      expect(jsonBody<{ code: string }>(await reject('0'.repeat(64)).expect(409)).code).toBe('TEMPLATE_CONTENT_CHANGED');
      const res = await reject(contentVersion).expect(201);
      expect(jsonBody<Template>(res).reviewStatus).toBe(TemplateReviewStatusENUM.REJECTED);

      const mineRes = await request(httpServer(app)).get(communityUrl(orgA.org.organizationId, '/mine')).set('Authorization', `Bearer ${publisherA.accessToken}`).expect(200);
      const row = jsonBody<MyCommunityTemplateRowDTO[]>(mineRes).find((r) => r.templateId === rejectId);
      expect(row?.reviewStatus).toBe(TemplateReviewStatusENUM.REJECTED);
      expect(row?.reviewNote).toBe(reason);
    });

    it('reinstate the suspended (manual-admin) row -> LIVE again', async () => {
      const res = await request(httpServer(app)).post(`/admin/templates/review/${suspendedId}/reinstate`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(201);
      expect(jsonBody<Template>(res).reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
    });

    it('resolve a report on the threshold-suspended row -> openReportOrgCount drops', async () => {
      const reportsRes = await request(httpServer(app)).get(`/admin/templates/review/${reportSuspendedTemplateId}/reports`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(200);
      const reports = jsonBody<TemplateReportRowDTO[]>(reportsRes);
      expect(reports.length).toBeGreaterThanOrEqual(3);

      const resolveRes = await request(httpServer(app)).post(`/admin/templates/review/reports/${reports[0].reportId}/resolve`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(201);
      expect(jsonBody<TemplateReportRowDTO>(resolveRes).status).toBe('RESOLVED');

      const queueRes = await request(httpServer(app)).get('/admin/templates/review').set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(200);
      const row = jsonBody<AdminCommunityTemplateRowDTO[]>(queueRes).find((r) => r.templateId === reportSuspendedTemplateId);
      expect(row?.openReportOrgCount).toBe(2);
    });
  });

  // ─── 9. Install counter ───────────────────────────────────────────────────

  describe('9. Install counter', () => {
    const installedCount = async (): Promise<number | undefined> => {
      const mineRes = await request(httpServer(app)).get(communityUrl(orgA.org.organizationId, '/mine')).set('Authorization', `Bearer ${publisherA.accessToken}`).expect(200);
      return jsonBody<MyCommunityTemplateRowDTO[]>(mineRes).find((r) => r.templateId === primaryLiveTemplateId)?.installCount;
    };

    it('org B installs the LIVE community template -> installCount becomes 1; a REPEAT install by org B does NOT double-count (per-org dedupe)', async () => {
      const res = await request(httpServer(app))
        .post(`/organizations/${orgB.org.organizationId}/flows`)
        .set('Authorization', `Bearer ${memberB.accessToken}`)
        .send({ name: `e2e-installed-from-community-${Date.now()}`, basedOnTemplateId: primaryLiveTemplateId })
        .expect(201);
      expect(jsonBody<{ flowId: string }>(res).flowId).toBeTruthy();
      expect(await installedCount()).toBe(1);

      // Same org installs the same template again — the template_installs unique
      // (templateId, organizationId) makes the counter idempotent per org.
      await request(httpServer(app))
        .post(`/organizations/${orgB.org.organizationId}/flows`)
        .set('Authorization', `Bearer ${memberB.accessToken}`)
        .send({ name: `e2e-installed-from-community-again-${Date.now()}`, basedOnTemplateId: primaryLiveTemplateId })
        .expect(201);
      expect(await installedCount()).toBe(1); // still 1, not 2
    });

    it('a DISTINCT org installing the same template increments installCount to 2', async () => {
      // A flow-capable member of org A (distinct from org B) → counts as +1.
      // publisherA holds FLOW_EDIT only platform-wide, so bootstrap a
      // real org-A member who can POST /flows.
      const memberA = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.MEMBER);
      await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/flows`)
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .send({ name: `e2e-installed-from-community-orgA-${Date.now()}`, basedOnTemplateId: primaryLiveTemplateId })
        .expect(201);
      expect(await installedCount()).toBe(2);
    });

    it('creating a flow from a PLATFORM template does not touch its installCount', async () => {
      await request(httpServer(app))
        .post(`/organizations/${orgB.org.organizationId}/flows`)
        .set('Authorization', `Bearer ${memberB.accessToken}`)
        .send({ name: `e2e-installed-from-platform-${Date.now()}`, basedOnTemplateId: platformTemplateId })
        .expect(201);

      const row = await ds.getRepository(Template).findOneOrFail({ where: { templateId: platformTemplateId } });
      expect(row.installCount).toBe(0);
    });
  });

  // ─── 10. Rating ────────────────────────────────────────────────────────────

  describe('10. Rating', () => {
    it('org B PUT rating -> thumbsUpCount 1, viewerHasThumbsUp true for B / false for a different org-A user', async () => {
      await request(httpServer(app))
        .put(communityUrl(orgB.org.organizationId, `/${primaryLiveTemplateId}/rating`))
        .set('Authorization', `Bearer ${memberB.accessToken}`)
        .expect(204);

      const bRes = await request(httpServer(app)).get(communityUrl(orgB.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberB.accessToken}`).expect(200);
      const bRow = jsonBody<CommunityTemplateListResponseDTO>(bRes).items.find((i) => i.templateId === primaryLiveTemplateId);
      expect(bRow?.thumbsUpCount).toBe(1);
      expect(bRow?.viewerHasThumbsUp).toBe(true);

      const aRes = await request(httpServer(app)).get(communityUrl(orgA.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberA.accessToken}`).expect(200);
      const aRow = jsonBody<CommunityTemplateListResponseDTO>(aRes).items.find((i) => i.templateId === primaryLiveTemplateId);
      expect(aRow?.thumbsUpCount).toBe(1);
      expect(aRow?.viewerHasThumbsUp).toBe(false);
    });

    it('a second PUT is idempotent (still thumbsUpCount 1)', async () => {
      await request(httpServer(app))
        .put(communityUrl(orgB.org.organizationId, `/${primaryLiveTemplateId}/rating`))
        .set('Authorization', `Bearer ${memberB.accessToken}`)
        .expect(204);

      const res = await request(httpServer(app)).get(communityUrl(orgB.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberB.accessToken}`).expect(200);
      const row = jsonBody<CommunityTemplateListResponseDTO>(res).items.find((i) => i.templateId === primaryLiveTemplateId);
      expect(row?.thumbsUpCount).toBe(1);
    });

    it('DELETE retracts the rating', async () => {
      await request(httpServer(app))
        .delete(communityUrl(orgB.org.organizationId, `/${primaryLiveTemplateId}/rating`))
        .set('Authorization', `Bearer ${memberB.accessToken}`)
        .expect(204);

      const res = await request(httpServer(app)).get(communityUrl(orgB.org.organizationId, '?limit=100')).set('Authorization', `Bearer ${memberB.accessToken}`).expect(200);
      const row = jsonBody<CommunityTemplateListResponseDTO>(res).items.find((i) => i.templateId === primaryLiveTemplateId);
      expect(row?.thumbsUpCount).toBe(0);
      expect(row?.viewerHasThumbsUp).toBe(false);
    });
  });

  // ─── 11. Pending-update drift (carried from Task 9's fix) ─────────────────

  describe('11. Pending-update drift (Task-9 fix, proven against real Postgres)', () => {
    let templateId: string;

    it('publish -> LIVE -> publishUpdate stages a pending graph -> pendingReviewStatus PENDING_REVIEW', async () => {
      templateId = await publishClean(publisherA.accessToken, orgA.org.organizationId, orgA.flow.flowId, `e2e-drift-${Date.now()}`);

      llmScreen.screen.mockResolvedValueOnce({ outcome: 'FLAGGED', findings: [{ code: 'llm_flag', detail: 'drift-pending-update' }] });
      await request(httpServer(app))
        .post(communityUrl(orgA.org.organizationId, `/${templateId}/publish-update`))
        .set('Authorization', `Bearer ${publisherA.accessToken}`)
        .send({ sourceFlowId: orgA.flow.flowId, name: `e2e-drift-updated-${Date.now()}`, attribution: TemplateAttributionENUM.ORG_NAME })
        .expect(201);

      const row = await waitForPendingReviewStatus(app, publisherA.accessToken, orgA.org.organizationId, templateId, TemplateReviewStatusENUM.PENDING_REVIEW);
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
      expect(row.pendingReviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
    });

    it('admin suspends the row (pending update preserved)', async () => {
      const res = await request(httpServer(app)).post(`/admin/templates/review/${templateId}/suspend`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(201);
      const body = jsonBody<Template>(res);
      expect(body.reviewStatus).toBe(TemplateReviewStatusENUM.SUSPENDED);
      expect(body.pendingReviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
    });

    it('approve the pending update while SUSPENDED -> 409 (not a silent mutation)', async () => {
      await request(httpServer(app)).post(`/admin/templates/review/${templateId}/approve`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(409);
    });

    it('reject the pending update while SUSPENDED -> 409 (not a silent mutation)', async () => {
      await request(httpServer(app)).post(`/admin/templates/review/${templateId}/reject`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).send({ reason: 'should not apply while suspended' }).expect(409);
    });

    it('the row is still SUSPENDED with the pending update intact after both failed transitions', async () => {
      const row = await ds.getRepository(Template).findOneOrFail({ where: { templateId } });
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.SUSPENDED);
      expect(row.pendingReviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
      expect(row.pendingNodes).not.toBeNull();
    });

    it('reinstate -> LIVE, pending update still preserved', async () => {
      const res = await request(httpServer(app)).post(`/admin/templates/review/${templateId}/reinstate`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(201);
      const body = jsonBody<Template>(res);
      expect(body.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
      expect(body.pendingReviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
    });

    it('approve now succeeds -> promotes the pending graph, clears pending columns', async () => {
      const detail = async () => jsonBody<AdminCommunityTemplateDetailDTO>(await request(httpServer(app)).get(`/admin/templates/review/${templateId}`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).expect(200));
      const { staged, contentVersion } = await detail();
      expect(staged).not.toBeNull();
      const res = await request(httpServer(app)).post(`/admin/templates/review/${templateId}/approve`).set('Authorization', `Bearer ${reviewAdmin.accessToken}`).send({ contentVersion }).expect(201);
      const body = jsonBody<Template>(res);
      expect(body.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
      expect(body.pendingReviewStatus).toBeNull();
      expect(await detail()).toMatchObject({ staged: null, current: staged });
    });
  });
});
