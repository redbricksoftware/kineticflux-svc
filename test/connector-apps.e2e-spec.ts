import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, In, IsNull } from 'typeorm';
import request from 'supertest';
import type { Response } from 'supertest';
import { ConnectorOauthApp, Permission, PermissionENUM, PlatformAuditLog, Role, RoleENUM, RoleMembership, RolePermission, SecretAccessActorTypeENUM, SecretAccessLog, SecretAccessSourceENUM, User } from '@kineticflux/shared-dto';
import type { ConnectorOauthAppViewDTO } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { ConnectorOauthAppService } from '../src/connector-apps/services/connectorOauthApp.service.js';
import { KFEventEmitterV2 } from '../src/shared/events/kfEventEmitterV2.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, bootstrapPlatformUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { prodValidationPipe } from './helpers/validationPipe.js';
import { isVaultE2EEnabled } from './helpers/vaultTestcontainer.js';

/**
 * E2E coverage for `/admin/connector-apps` — the platform-admin CRUD over the
 * connector OAuth-app credential store.
 *
 * Runs against a **real Vault testcontainer** (booted once by jest globalSetup;
 * see `global-setup-vault.ts`), NOT a mocked `VaultClient`. That is the point of
 * this suite: the whole contract under test is "the plaintext secret goes into
 * Vault and never comes back out of the API", and a mocked client cannot prove
 * either half. Read-modify-write of the shared credential blob (case 3) likewise
 * only exercises anything against a real KV v2 mount.
 *
 * Skipped cleanly when `KF_E2E_VAULT=skip` (host without Docker) — same guard
 * the orgVault suites use.
 *
 * Covered:
 *  1. PUT as platform admin → 200, clientId echoed, hasClientSecret true, and
 *     the raw response never contains the client-secret canary.
 *  2. GET list → contains the vendor; raw response never contains the canary.
 *  3. Partial rotation (signingSecret only) → clientSecret survives the
 *     read-modify-write; hasSigningSecret flips true.
 *  4. RBAC: org-scoped admin → 403; platform user without
 *     CONNECTOR_APP_CONFIGURE → 403; unauthenticated → 401.
 *  5. DELETE → 204 and the vendor leaves the list; repeat DELETE still 204.
 *  6. Audit: `connector_app.updated` / `connector_app.deleted` rows land in
 *     platform_audit_logs with the changed field NAMES (never values).
 *  7. The row's update timestamp actually moves: `updatedAt` is non-null on a
 *     PUT whose body changes no column, and `updatedDate` ADVANCES in the DB
 *     across a pure secret rotation. Both guard the explicit
 *     standardFields.updatedDate stamp in `upsert()` — TypeORM skips the
 *     UPDATE outright for a body with no column diff, which would freeze the
 *     very timestamp ConnectorAppConfigService uses to decide whether to
 *     re-read Vault.
 *  8. The stored registration actually DRIVES the Zendesk OAuth flow: the
 *     authorize URL is built from the stored clientId/redirectUri while
 *     conflicting env vars are set, `enabled:false` disables the flow anyway,
 *     and the shared `OAUTH_STATE_SECRET` signs state when the per-vendor var
 *     is empty. The only case here that exercises the whole chain — admin PUT →
 *     Vault → snapshot → `envOr` → vendor service.
 */

/** Client secret that must never appear in any response body. */
const CLIENT_SECRET_CANARY = 'canary-cs-e2e';
/** Signing secret that must never appear in any response body. */
const SIGNING_SECRET_CANARY = 'canary-sign-e2e';
const VENDOR = 'zendesk';
const REDIRECT_URI = 'http://localhost:3000/connectors/zendesk/oauth/callback';

/**
 * Asserts a secret does not appear ANYWHERE in the response — the parsed body
 * and the raw wire text both, because a leak could ride in a field the DTO type
 * does not describe (an error payload, an unexpected passthrough) and
 * `res.body` alone would not show it.
 */
function expectNoSecretLeak(res: Response, ...secrets: string[]): void {
  const raw = `${res.text ?? ''}${JSON.stringify(res.body)}`;
  for (const secret of secrets) expect(raw).not.toContain(secret);
}

// ─── Platform-admin bootstrapper ────────────────────────────────────────────

interface PlatformAdminUser {
  user: User;
  roleMembershipId: string;
  accessToken: string;
  /** Permissions the seeded PLATFORM_ADMIN role actually grants, of those requested. */
  grantedPermissions: PermissionENUM[];
}

/**
 * Mints a PLATFORM_ADMIN whose JWT carries only the permissions the SEEDED
 * PLATFORM_ADMIN role actually grants (mirrors `assist-config.e2e-spec.ts`).
 *
 * The intersection is load-bearing, not ceremony: it is what makes this suite a
 * live test of `rbacSeed.service.ts`. If the seeder ever stopped granting
 * CONNECTOR_APP_CONFIGURE to PLATFORM_ADMIN, the token would carry no
 * permissions and every route below would 403 — whereas
 * `bootstrapPlatformUser()` (which stuffs the requested permissions straight
 * into the JWT) would keep passing against a broken seed.
 */
async function bootstrapPlatformAdmin(ds: DataSource, jwt: JwtService): Promise<PlatformAdminUser> {
  const userRepo = ds.getRepository(User);
  const roleRepo = ds.getRepository(Role);
  const permRepo = ds.getRepository(Permission);
  const rolePermRepo = ds.getRepository(RolePermission);
  const memRepo = ds.getRepository(RoleMembership);

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const user = await userRepo.save(
    userRepo.create({
      emailOrUserName: `e2e-connector-apps-${stamp}@e2e.test`,
      name: `e2e-connector-apps-${stamp}`,
      isAccountActive: true,
      tokenVersion: 1,
    }),
  );

  const platformAdminRole = await roleRepo.findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });

  const membership = await memRepo.save(
    memRepo.create({
      userId: user.userId,
      organizationId: undefined,
      roleId: platformAdminRole.roleId,
      isActive: true,
    }),
  );

  const allPerms = await permRepo.find();
  const permByEnum = new Map(allPerms.map((p) => [p.permissionENUM, p]));
  const grantedRolePerms = await rolePermRepo.find({
    where: { role: { roleId: platformAdminRole.roleId } },
    relations: { permission: true },
  });
  const grantedPermIds = new Set(grantedRolePerms.map((rp) => rp.permission?.permissionId).filter((id): id is string => !!id));

  const grantedPermissions = [PermissionENUM.CONNECTOR_APP_CONFIGURE].filter((p) => {
    const row = permByEnum.get(p);
    return row !== undefined && grantedPermIds.has(row.permissionId);
  });

  const accessToken = jwt.sign(
    {
      sub: user.userId,
      username: user.emailOrUserName,
      tokenVersion: user.tokenVersion,
      userPermissions: [{ organizationId: null, permissions: grantedPermissions }],
    },
    { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '15m' },
  );

  return { user, roleMembershipId: membership.roleMembershipId, accessToken, grantedPermissions };
}

// ─── Suite ───────────────────────────────────────────────────────────────────

const describeVault = isVaultE2EEnabled() ? describe : describe.skip;

describeVault('Connector OAuth apps — /admin/connector-apps (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let platformAdmin: PlatformAdminUser;
  /** Platform-scoped JWT that deliberately lacks CONNECTOR_APP_CONFIGURE. */
  let platformNonConfigurer: BootstrappedUser;
  /** Genuine org ADMIN — org-scoped grants never satisfy an /admin route. */
  let orgAdmin: BootstrappedUser;
  let orgId: string;

  /**
   * GETs the list, retrying until `predicate` holds.
   *
   * The presence flags (`hasClientSecret` / `hasSigningSecret`) on the LIST path
   * are served from the process-local snapshot, which `ConnectorAppConfigService`
   * refreshes from the `connector_app.*` event — dispatched synchronously but
   * handled asynchronously, so it is not guaranteed to have landed by the time
   * the mutation's HTTP response returns. That is the designed contract (the
   * list must not cost N Vault round-trips), so the test waits for convergence
   * rather than pretending the read is immediate.
   */
  async function listUntil(predicate: (rows: ConnectorOauthAppViewDTO[]) => boolean): Promise<Response> {
    let res = await request(httpServer(app)).get('/admin/connector-apps').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
    for (let i = 0; i < 40 && !predicate(jsonBody<ConnectorOauthAppViewDTO[]>(res)); i++) {
      await new Promise((r) => setTimeout(r, 50));
      res = await request(httpServer(app)).get('/admin/connector-apps').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
    }
    return res;
  }

  /**
   * Polls for the NEWEST audit row of `action` that satisfies `predicate` —
   * `MutationAuditConsumer.write()` is fire-and-forget, so the row for the
   * mutation just made may not exist yet. Without the predicate this would
   * happily return an EARLIER row for the same action and assert against the
   * wrong mutation.
   */
  async function waitForAudit(action: string, predicate: (row: PlatformAuditLog) => boolean = () => true): Promise<PlatformAuditLog | null> {
    for (let i = 0; i < 40; i++) {
      const row = await ds.getRepository(PlatformAuditLog).findOne({
        where: { action, actorUserId: platformAdmin.user.userId, targetResourceId: VENDOR },
        // uuid v7 ids are time-ordered, so they break a same-millisecond
        // createdAt tie in insertion order.
        order: { createdAt: 'DESC', id: 'DESC' },
      });
      if (row && predicate(row)) return row;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  }

  /** The changed-field NAMES an audit row recorded, if any. */
  function changedFieldsOf(row: PlatformAuditLog): string[] | undefined {
    return (row.metadata as { changedFields?: string[] } | null)?.changedFields;
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    const fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;

    platformAdmin = await bootstrapPlatformAdmin(ds, jwt);
    platformNonConfigurer = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.DASHBOARD_VIEW]);
    orgAdmin = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.CONNECTOR_APP_CONFIGURE], RoleENUM.ADMIN);
  }, 90_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      await ds.getRepository(PlatformAuditLog).delete({ actorUserId: platformAdmin.user.userId });
      // Platform-scope Vault audit rows have organizationId null, so
      // deleteSeededOrg does not sweep them. Two actors produce them here: the
      // admin (its own reads/writes/purge) and `connector-app-config` — NOT a
      // fixture of this suite but T3's global system actor for the snapshot
      // reload, whose only Vault reads in this worker DB are of rows this suite
      // created. Deleted by actorId rather than a blanket `organizationId IS
      // NULL` so sibling suites sharing the worker DB keep their own
      // platform-scope rows.
      await ds.getRepository(SecretAccessLog).delete({ organizationId: IsNull(), actorId: In([platformAdmin.user.userId, 'connector-app-config']) });
      await ds.getRepository(ConnectorOauthApp).delete({ vendor: VENDOR });

      await deleteBootstrappedUser(ds, orgAdmin);
      await deleteBootstrappedUser(ds, platformNonConfigurer);
      await ds.getRepository(RoleMembership).delete({ roleMembershipId: platformAdmin.roleMembershipId });
      await ds.getRepository(User).delete({ userId: platformAdmin.user.userId });
      await deleteSeededOrg(ds, orgId);
    }
    await app?.close();
  });

  // ─── rbacSeed live-grant proof ─────────────────────────────────────────────

  describe('rbacSeed grant', () => {
    it('the seeded PLATFORM_ADMIN role actually grants CONNECTOR_APP_CONFIGURE', () => {
      // Asserted directly as well as implicitly (every 200 below depends on it),
      // so a regression in rbacSeed reports itself as a seed failure rather than
      // as six unexplained 403s.
      expect(platformAdmin.grantedPermissions).toContain(PermissionENUM.CONNECTOR_APP_CONFIGURE);
    });
  });

  // ─── 1. PUT creates the registration and never echoes the secret ────────────

  describe('PUT /admin/connector-apps/:vendor', () => {
    it('creates the registration, reports secret PRESENCE, and never echoes the secret', async () => {
      const res = await request(httpServer(app)).put(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ clientId: 'cid-e2e', clientSecret: CLIENT_SECRET_CANARY, redirectUri: REDIRECT_URI }).expect(200);

      const body = jsonBody<ConnectorOauthAppViewDTO>(res);
      expect(body.vendor).toBe(VENDOR);
      expect(body.clientId).toBe('cid-e2e');
      expect(body.redirectUri).toBe(REDIRECT_URI);
      expect(body.enabled).toBe(true);
      expect(body.hasClientSecret).toBe(true);
      expect(body.hasSigningSecret).toBe(false);
      expect(body.updatedByUserId).toBe(platformAdmin.user.userId);

      expectNoSecretLeak(res, CLIENT_SECRET_CANARY);
    });

    it('reports a non-null updatedAt even when the body changes no column', async () => {
      // `enabled` is already true, so this body changes nothing on the row —
      // the same shape as a pure secret rotation, and precisely the case where
      // TypeORM's save() diff comes back empty and it skips the UPDATE (and
      // @UpdateDateColumn with it), then echoes back the plain object it was
      // handed. upsert() therefore stamps standardFields.updatedDate itself;
      // this test is the guard on that stamp, and fails without it. See the
      // rationale at connectorOauthApp.service.ts's `next` payload.
      const res = await request(httpServer(app)).put(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ enabled: true }).expect(200);

      const body = jsonBody<ConnectorOauthAppViewDTO>(res);
      expect(body.updatedAt).not.toBeNull();
      expect(typeof body.updatedAt).toBe('string');
      expect(Number.isNaN(Date.parse(String(body.updatedAt)))).toBe(false);
    });

    it('accepts an empty body as a no-op update (PATCH semantics)', async () => {
      const res = await request(httpServer(app)).put(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({}).expect(200);

      const body = jsonBody<ConnectorOauthAppViewDTO>(res);
      expect(body.clientId).toBe('cid-e2e');
      expect(body.hasClientSecret).toBe(true);
    });

    it('rejects a vendor slug outside the Vault-path character set (400)', async () => {
      const res = await request(httpServer(app)).put('/admin/connector-apps/..%2Fetc').set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ clientId: 'x' }).expect(400);

      // The service deliberately does not echo the caller-supplied slug.
      expect(jsonBody<{ message: string }>(res).message).not.toContain('etc');
    });
  });

  // ─── 2. GET list ────────────────────────────────────────────────────────────

  describe('GET /admin/connector-apps', () => {
    it('lists the vendor with presence flags and never echoes the secret', async () => {
      const res = await listUntil((rows) => rows.some((r) => r.vendor === VENDOR && r.hasClientSecret));

      const rows = jsonBody<ConnectorOauthAppViewDTO[]>(res);
      const row = rows.find((r) => r.vendor === VENDOR);
      expect(row).toBeDefined();
      expect(row!.clientId).toBe('cid-e2e');
      expect(row!.hasClientSecret).toBe(true);
      expect(row!.updatedAt).not.toBeNull();

      expectNoSecretLeak(res, CLIENT_SECRET_CANARY);
    });
  });

  // ─── 3. Partial rotation preserves the rest of the blob ─────────────────────

  describe('PUT /admin/connector-apps/:vendor (partial rotation)', () => {
    it('adding a signingSecret leaves the existing clientSecret intact', async () => {
      const before = await ds.getRepository(ConnectorOauthApp).findOneOrFail({ where: { vendor: VENDOR } });
      const res = await request(httpServer(app)).put(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ signingSecret: SIGNING_SECRET_CANARY }).expect(200);
      const after = await ds.getRepository(ConnectorOauthApp).findOneOrFail({ where: { vendor: VENDOR } });

      // A rotation that touches ONLY Vault leaves every column of this row
      // identical, so TypeORM's save() diff comes back empty and it skips the
      // UPDATE — and @UpdateDateColumn with it. This advances ONLY because
      // upsert() stamps standardFields.updatedDate explicitly; drop that stamp
      // and this assertion fails. The timestamp is the token
      // ConnectorAppConfigService's `vaultReadMarks` compares to decide whether
      // to re-read Vault, so a frozen one means the rotated credential is never
      // picked up by the snapshot at all. Asserted against the DB, not the
      // response: the response could report a timestamp the row does not
      // actually carry.
      expect(after.standardFields.updatedDate!.getTime()).toBeGreaterThan(before.standardFields.updatedDate!.getTime());

      const body = jsonBody<ConnectorOauthAppViewDTO>(res);
      // The three secrets share ONE Vault blob, so a rotation that did a blind
      // write instead of a read-modify-write would drop the client secret here.
      expect(body.hasClientSecret).toBe(true);
      expect(body.hasSigningSecret).toBe(true);
      expect(body.clientId).toBe('cid-e2e');
      expect(body.redirectUri).toBe(REDIRECT_URI);

      expectNoSecretLeak(res, CLIENT_SECRET_CANARY, SIGNING_SECRET_CANARY);

      // And the same holds on the read path once the snapshot converges.
      const listRes = await listUntil((rows) => rows.some((r) => r.vendor === VENDOR && r.hasSigningSecret));
      const row = jsonBody<ConnectorOauthAppViewDTO[]>(listRes).find((r) => r.vendor === VENDOR);
      expect(row!.hasClientSecret).toBe(true);
      expect(row!.hasSigningSecret).toBe(true);
      expectNoSecretLeak(listRes, CLIENT_SECRET_CANARY, SIGNING_SECRET_CANARY);
    });

    describe('several administrators at once (svc-1008-06)', () => {
      const vendor = 'two-admins';
      const path = `connector-apps/${vendor}`;
      let actor: string;
      let vault: VaultClient;
      /** Each is what another process of svc would have: they share the database and Vault only. */
      let pods: ConnectorOauthAppService[];
      const apps = () => ds.getRepository(ConnectorOauthApp);
      const stored = async () => {
        const { value } = await vault.readWithVersion(path, { organizationId: null, actorType: SecretAccessActorTypeENUM.SYSTEM, actorId: 'e2e', source: SecretAccessSourceENUM.SVC });
        return value === null ? null : (JSON.parse(value) as Record<string, string>);
      };
      const forget = async () => {
        await pods[0].remove(vendor, actor);
        await apps().delete({ vendor });
      };

      beforeAll(() => {
        actor = platformAdmin.user.userId;
        vault = app.get(VaultClient, { strict: false });
        const events = app.get(KFEventEmitterV2, { strict: false });
        pods = [1, 2, 3].map(() => new ConnectorOauthAppService(apps(), apps(), vault, events));
      });
      afterEach(forget);

      it('all register the vendor for the first time: nothing is lost', async () => {
        for (let round = 0; round < 8; round++) {
          // In the last rounds they are in one process.
          const [a, b, c] = round < 5 ? pods : [pods[0], pods[0], pods[0]];
          await Promise.all([a.upsert(vendor, actor, { clientId: 'id' }), b.upsert(vendor, actor, { clientSecret: 'cs' }), c.upsert(vendor, actor, { signingSecret: 'sign' })]);
          expect(await stored()).toEqual({ clientId: 'id', clientSecret: 'cs', signingSecret: 'sign' });
          await forget();
        }
      }, 60_000);

      it('one deletes the registration while another one enters it: the row and the secrets fit', async () => {
        const seen = new Set<boolean>();
        for (let round = 0; round < 24; round++) {
          await pods[0].upsert(vendor, actor, { clientId: 'old', clientSecret: 'old' });
          const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
          await Promise.all([later(round % 4 === 0 ? 5 : 0).then(() => pods[0].remove(vendor, actor)), later((round % 8) * 5).then(() => pods[1].upsert(vendor, actor, { clientSecret: 'new' }))]);
          const isLive = await apps().existsBy({ vendor });
          seen.add(isLive);
          const secrets = await stored();
          if (isLive) expect(secrets).toEqual({ clientSecret: 'new' });
          else expect(secrets).toBeNull();
        }
        expect(seen).toContain(true);
      }, 60_000);

      it('the purge after a delete spares the secrets of who registered the vendor since', async () => {
        await pods[0].upsert(vendor, actor, { clientSecret: 'old' });
        const inside = pods[0] as unknown as { inTurn: (...args: unknown[]) => Promise<unknown> };
        const inTurn = inside.inTurn.bind(pods[0]);
        jest.spyOn(inside, 'inTurn').mockImplementationOnce(async (...args) => {
          const done = await inTurn(...args);
          await pods[1].upsert(vendor, actor, { clientSecret: 'new' });
          return done;
        });
        await pods[0].remove(vendor, actor);
        expect([await apps().existsBy({ vendor }), await stored()]).toEqual([true, { clientSecret: 'new' }]);
      });

      it('one changes the secret and another one the address: both stay', async () => {
        for (let round = 0; round < 8; round++) {
          await pods[0].upsert(vendor, actor, { clientId: 'id', clientSecret: 'old', redirectUri: 'https://old.invalid/', enabled: true });
          await Promise.all([pods[0].upsert(vendor, actor, { clientSecret: 'new' }), pods[1].upsert(vendor, actor, { redirectUri: 'https://new.invalid/', enabled: false })]);
          expect(await apps().findOneBy({ vendor })).toMatchObject({ redirectUri: 'https://new.invalid/', enabled: false });
          expect(await stored()).toEqual({ clientId: 'id', clientSecret: 'new' });
        }
      }, 60_000);

      it.each([
        ['the save', ''],
        ['the commit', 'DEFERRABLE INITIALLY DEFERRED'],
      ])('%s fails: the secrets are those of before, and none for a vendor that is new', async (_name, deferred) => {
        await ds.query(`CREATE FUNCTION refuse_app() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`);
        const refuse = () => ds.query(`CREATE CONSTRAINT TRIGGER refuse_app AFTER INSERT OR UPDATE ON connector_oauth_apps ${deferred} FOR EACH ROW EXECUTE FUNCTION refuse_app()`);
        const allow = () => ds.query('DROP TRIGGER IF EXISTS refuse_app ON connector_oauth_apps');
        try {
          await refuse();
          await expect(pods[0].upsert(vendor, actor, { clientSecret: 'cs-1' })).rejects.toThrow('refused by the test');
          expect(await stored()).toBeNull();
          await allow();
          await pods[0].upsert(vendor, actor, { clientId: 'id-1', clientSecret: 'cs-1' });
          await refuse();
          await expect(pods[0].upsert(vendor, actor, { clientSecret: 'cs-2' })).rejects.toThrow('refused by the test');
          expect(await stored()).toEqual({ clientId: 'id-1', clientSecret: 'cs-1' });
        } finally {
          await allow();
          await ds.query('DROP FUNCTION refuse_app()');
        }
      });

      it('who waits for a change that does not end takes no connection, and gets a 503', async () => {
        const holder = ds.createQueryRunner();
        await holder.startTransaction();
        try {
          await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))', [`connector-app:${vendor}`]);
          const waiting = Array.from({ length: 30 }, (_, n) => pods[n % 3].upsert(vendor, actor, { clientSecret: 'x' }).catch((err: unknown) => err));
          const since = Date.now();
          await Promise.all(Array.from({ length: 20 }, () => ds.query('SELECT pg_sleep(0.05)')));
          expect(Date.now() - since).toBeLessThan(2_000);
          expect(await pods[0].upsert('another-vendor', actor, { enabled: false })).toMatchObject({ enabled: false });
          for (const err of await Promise.all(waiting)) expect(err).toMatchObject({ status: 503, response: { code: 'CONNECTOR_APP_BUSY' } });
          expect(await stored()).toBeNull();
        } finally {
          await holder.rollbackTransaction();
          await holder.release();
          await apps().delete({ vendor: 'another-vendor' });
        }
      }, 40_000);
    });
  });

  // ─── 4. RBAC ────────────────────────────────────────────────────────────────

  describe('RBAC', () => {
    it('an org-scoped ADMIN gets 403 on every route', async () => {
      // The grant is org-scoped; `/admin/...` carries no :orgId, so the
      // evaluator's effective set for this token is empty.
      await request(httpServer(app)).get('/admin/connector-apps').set('Authorization', `Bearer ${orgAdmin.accessToken}`).expect(403);
      await request(httpServer(app)).put(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${orgAdmin.accessToken}`).send({ clientId: 'hijack' }).expect(403);
      await request(httpServer(app)).delete(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${orgAdmin.accessToken}`).expect(403);
    });

    it('a platform-scoped user WITHOUT CONNECTOR_APP_CONFIGURE gets 403', async () => {
      // Separates "wrong scope" from "wrong permission": this token is
      // platform-scoped, so only the missing permission can be rejecting it.
      await request(httpServer(app)).get('/admin/connector-apps').set('Authorization', `Bearer ${platformNonConfigurer.accessToken}`).expect(403);
      await request(httpServer(app)).put(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${platformNonConfigurer.accessToken}`).send({ clientId: 'hijack' }).expect(403);
    });

    it('an unauthenticated caller gets 401', async () => {
      await request(httpServer(app)).get('/admin/connector-apps').expect(401);
      await request(httpServer(app)).put(`/admin/connector-apps/${VENDOR}`).send({ clientId: 'hijack' }).expect(401);
      await request(httpServer(app)).delete(`/admin/connector-apps/${VENDOR}`).expect(401);
    });

    it('the rejected writes changed nothing', async () => {
      const res = await request(httpServer(app)).get('/admin/connector-apps').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
      const row = jsonBody<ConnectorOauthAppViewDTO[]>(res).find((r) => r.vendor === VENDOR);
      expect(row!.clientId).toBe('cid-e2e');
    });
  });

  // ─── 6. Audit rows (asserted before the DELETE clears the vendor) ───────────

  describe('platform audit trail', () => {
    it('writes a connector_app.updated row carrying the changed field NAMES', async () => {
      // The most recent update was the signingSecret rotation.
      const row = await waitForAudit('connector_app.updated', (candidate) => changedFieldsOf(candidate)?.includes('signingSecret') === true);
      expect(row).not.toBeNull();
      expect(row!.targetResourceType).toBe('connector_app');
      expect(row!.targetResourceId).toBe(VENDOR);
      // Platform-scope registration — deliberately no owning org.
      expect(row!.targetOrgId).toBeNull();
      expect(changedFieldsOf(row!)).toEqual(['signingSecret']);

      // The audit sink is durable storage: a VALUE here would be a permanent leak.
      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain(CLIENT_SECRET_CANARY);
      expect(serialized).not.toContain(SIGNING_SECRET_CANARY);
    });
  });

  // ─── 5. DELETE ──────────────────────────────────────────────────────────────

  describe('DELETE /admin/connector-apps/:vendor', () => {
    it('returns 204 and drops the vendor from the list', async () => {
      await request(httpServer(app)).delete(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(204);

      const res = await listUntil((rows) => !rows.some((r) => r.vendor === VENDOR));
      expect(jsonBody<ConnectorOauthAppViewDTO[]>(res).some((r) => r.vendor === VENDOR)).toBe(false);
    });

    it('is idempotent — deleting an unregistered vendor still returns 204', async () => {
      await request(httpServer(app)).delete(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(204);
      await request(httpServer(app)).delete('/admin/connector-apps/never-registered').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(204);
    });

    it('writes a connector_app.deleted audit row', async () => {
      const row = await waitForAudit('connector_app.deleted');
      expect(row).not.toBeNull();
      expect(row!.targetResourceType).toBe('connector_app');
      expect(row!.targetOrgId).toBeNull();
    });

    it('re-registering after a delete starts from defaults, not the deleted row', async () => {
      // The unique index on `vendor` is not partial, so the soft-deleted row
      // still owns the slot — a re-create must restore that row rather than
      // INSERT a second one (23505), and must not resurrect its old config.
      const res = await request(httpServer(app)).put(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ clientId: 'cid-recreated' }).expect(200);

      const body = jsonBody<ConnectorOauthAppViewDTO>(res);
      expect(body.clientId).toBe('cid-recreated');
      expect(body.redirectUri).toBeNull();
      expect(body.hasClientSecret).toBe(false);
      expect(body.hasSigningSecret).toBe(false);

      const rows = await ds.getRepository(ConnectorOauthApp).find({ where: { vendor: VENDOR }, withDeleted: true });
      expect(rows).toHaveLength(1);
      expect(rows[0].standardFields?.deletedDate ?? null).toBeNull();
    });
  });

  // ─── 8. The stored registration actually drives the OAuth flow ──────────────

  describe('store-driven Zendesk OAuth flow', () => {
    // Deliberately DIFFERENT from the env values set below: every assertion here
    // is "the store won", which a shared value could not distinguish.
    const STORE_CLIENT_ID = 'store-cid-drives-the-flow';
    const STORE_REDIRECT_URI = 'https://store.example.test/connectors/zendesk/oauth/callback';
    const ENV_CLIENT_ID = 'env-cid-must-lose';
    const ENV_REDIRECT_URI = 'https://env.example.test/must-lose';
    const SHARED_STATE_SECRET = 'shared-state-secret-e2e-0123456789abcdef';
    const SUBDOMAIN = 'acmedev';

    const envKeys = ['ZENDESK_OAUTH_CLIENT_ID', 'ZENDESK_OAUTH_CLIENT_SECRET', 'ZENDESK_OAUTH_REDIRECT_URI', 'ZENDESK_OAUTH_STATE_SECRET', 'OAUTH_STATE_SECRET'] as const;
    const savedEnv = new Map<string, string | undefined>();

    /** Polls the deployment-config probe until it reports `want`. */
    async function statusUntil(want: boolean): Promise<void> {
      for (let i = 0; i < 40; i++) {
        const res = await request(httpServer(app)).get(`/organizations/${orgId}/connectors/zendesk/oauth/status`).set('Authorization', `Bearer ${orgAdmin.accessToken}`).expect(200);
        if (jsonBody<{ configured: boolean }>(res).configured === want) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Zendesk oauth/status never reported configured=${want}`);
    }

    beforeAll(async () => {
      for (const key of envKeys) savedEnv.set(key, process.env[key]);

      // `.env` ships working ZENDESK_OAUTH_* values and the e2e tier loads it
      // (setupFiles: dotenv/config), so without this the flow would be
      // configured either way and the test would prove nothing.
      process.env.ZENDESK_OAUTH_CLIENT_ID = ENV_CLIENT_ID;
      process.env.ZENDESK_OAUTH_CLIENT_SECRET = 'env-cs-must-lose';
      process.env.ZENDESK_OAUTH_REDIRECT_URI = ENV_REDIRECT_URI;
      // Set-but-EMPTY, the shape `.env.example` ships. The flow can only reach a
      // signed state token via the shared key below.
      process.env.ZENDESK_OAUTH_STATE_SECRET = '';
      process.env.OAUTH_STATE_SECRET = SHARED_STATE_SECRET;

      await request(httpServer(app))
        .put(`/admin/connector-apps/${VENDOR}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ clientId: STORE_CLIENT_ID, clientSecret: CLIENT_SECRET_CANARY, redirectUri: STORE_REDIRECT_URI, enabled: true })
        .expect(200);

      // `listViews` renders from the same process-local snapshot the connector
      // chokepoint reads, so convergence there IS convergence for the flow.
      await listUntil((rows) => rows.some((r) => r.vendor === VENDOR && r.clientId === STORE_CLIENT_ID && r.hasClientSecret));
    }, 30_000);

    afterAll(() => {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    it('builds the authorize URL from the STORED credentials, not the env vars', async () => {
      // 200 here is itself the proof that the shared OAUTH_STATE_SECRET reached
      // the signing path: the per-vendor var is empty, and minting state with no
      // HMAC key throws rather than returning a URL.
      const res = await request(httpServer(app)).post(`/organizations/${orgId}/connectors/zendesk/oauth/start`).set('Authorization', `Bearer ${orgAdmin.accessToken}`).send({ subdomain: SUBDOMAIN }).expect(200);

      const url = new URL(jsonBody<{ authorizeUrl: string }>(res).authorizeUrl);
      expect(url.host).toBe(`${SUBDOMAIN}.zendesk.com`);
      expect(url.searchParams.get('client_id')).toBe(STORE_CLIENT_ID);
      expect(url.searchParams.get('redirect_uri')).toBe(STORE_REDIRECT_URI);
      // Asserted negatively too: a resolution order that read env FIRST and the
      // store only as a fallback would still put a client_id on the URL.
      expect(url.searchParams.get('client_id')).not.toBe(ENV_CLIENT_ID);
      expect(url.searchParams.get('redirect_uri')).not.toBe(ENV_REDIRECT_URI);
      expect(url.searchParams.get('state')).toBeTruthy();

      // The client secret belongs in the token exchange, never in a URL handed
      // to the browser.
      expectNoSecretLeak(res, CLIENT_SECRET_CANARY);
    });

    it('reports configured while the registration is enabled', async () => {
      await statusUntil(true);
    });

    it('disabling the registration disables the flow even though the env vars are set', async () => {
      // The security contract of the `enabled` flag: an admin who turns a vendor
      // off must not have the legacy env credentials silently take over.
      // Asserted true FIRST so a false→false run cannot pass this for the wrong
      // reason (e.g. a deployment that was never configured at all).
      await statusUntil(true);

      await request(httpServer(app)).put(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ enabled: false }).expect(200);

      await statusUntil(false);
      await request(httpServer(app)).post(`/organizations/${orgId}/connectors/zendesk/oauth/start`).set('Authorization', `Bearer ${orgAdmin.accessToken}`).send({ subdomain: SUBDOMAIN }).expect(503);
    });

    it('re-enabling restores the flow on the stored credentials', async () => {
      await request(httpServer(app)).put(`/admin/connector-apps/${VENDOR}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ enabled: true }).expect(200);

      await statusUntil(true);
      const res = await request(httpServer(app)).post(`/organizations/${orgId}/connectors/zendesk/oauth/start`).set('Authorization', `Bearer ${orgAdmin.accessToken}`).send({ subdomain: SUBDOMAIN }).expect(200);
      expect(new URL(jsonBody<{ authorizeUrl: string }>(res).authorizeUrl).searchParams.get('client_id')).toBe(STORE_CLIENT_ID);
    });
  });
});
