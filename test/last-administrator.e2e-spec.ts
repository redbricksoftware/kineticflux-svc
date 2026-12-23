import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, type EntityManager } from 'typeorm';
import request from 'supertest';
import { Organization, PermissionENUM, PlatformAuditLog, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

/** An organization always keeps somebody who can administer it (ruling D34). */
describe('The last administrator of an organization (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let staff: BootstrappedUser;
  let orgId: string;
  const orgs: string[] = [];
  const people: BootstrappedUser[] = [];

  async function person(role: RoleENUM, organizationId = orgId): Promise<BootstrappedUser> {
    const p = await bootstrapTestUser(ds, organizationId, jwt, [PermissionENUM.MEMBERSHIP_MANAGE], role);
    people.push(p);
    return p;
  }
  async function newOrg(): Promise<string> {
    const { org } = await seedOrgAndFlow(ds);
    orgs.push(org.organizationId);
    return org.organizationId;
  }

  type Way = 'removed' | 'deactivated' | 'demoted' | 'account closed';
  const WAYS: Way[] = ['removed', 'deactivated', 'demoted', 'account closed'];
  const attempt = (how: Way, target: BootstrappedUser, by: BootstrappedUser, organizationId = orgId): request.Test => {
    const membership = `/organizations/${organizationId}/memberships/${target.roleMembershipId}`;
    const as = `Bearer ${by.accessToken}`;
    if (how === 'removed') return request(httpServer(app)).delete(membership).set('Authorization', as);
    if (how === 'account closed') return request(httpServer(app)).patch(`/admin/users/${target.user.userId}`).set('Authorization', `Bearer ${staff.accessToken}`).send({ isAccountActive: false });
    return request(httpServer(app))
      .patch(membership)
      .set('Authorization', as)
      .send(how === 'demoted' ? { roleENUM: RoleENUM.MEMBER } : { isActive: false });
  };
  const administrators = async (organizationId = orgId): Promise<number> => {
    const rows = await ds.getRepository(RoleMembership).find({ where: { organizationId, isActive: true }, relations: { role: true, user: true } });
    return rows.filter((m) => [RoleENUM.OWNER, RoleENUM.ADMIN].includes(m.role.roleENUM as RoleENUM) && m.user.isAccountActive).length;
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    staff = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.SUPER_ADMIN_SUPER_ADMIN, PermissionENUM.MEMBERSHIP_MANAGE]);
  });
  beforeEach(async () => {
    orgId = await newOrg();
  });
  afterAll(async () => {
    for (const p of people) {
      await ds.getRepository(RoleMembership).createQueryBuilder().delete().where('"userId" = :userId', { userId: p.user.userId }).execute();
      await deleteBootstrappedUser(ds, p);
    }
    await ds.getRepository(PlatformAuditLog).delete({ actorUserId: staff.user.userId });
    await deleteBootstrappedUser(ds, staff);
    for (const o of orgs) await deleteSeededOrg(ds, o);
    await app.close();
  });

  describe.each([RoleENUM.OWNER, RoleENUM.ADMIN])('when it is an %s', (role) => {
    it.each(WAYS)('cannot be %s, by themselves or by staff', async (how) => {
      const last = await person(role);
      await person(RoleENUM.MEMBER);
      const refused = await attempt(how, last, last).expect(409);
      expect(refused.body).toMatchObject({ code: 'LAST_ADMINISTRATOR' });
      // Staff can never touch the membership of an owner, the last one or not (svc-073-04).
      await attempt(how, last, staff).expect(role === RoleENUM.OWNER && how !== 'account closed' ? 403 : 409);
      expect(await administrators()).toBe(1);
      expect((await ds.getRepository(User).findOneByOrFail({ userId: last.user.userId })).tokenVersion).toBe(last.user.tokenVersion);
    });
  });

  it.each(WAYS)('an owner can be %s while an admin is left, and the other way round', async (how) => {
    const other = await newOrg();
    for (const [organizationId, leaves, stays] of [
      [orgId, RoleENUM.OWNER, RoleENUM.ADMIN],
      [other, RoleENUM.ADMIN, RoleENUM.OWNER],
    ] as const) {
      const [first, last] = [await person(leaves, organizationId), await person(stays, organizationId)];
      await attempt(how, first, first, organizationId).expect(how === 'removed' ? 204 : 200);
      await attempt(how, last, last, organizationId).expect(409);
    }
  });

  it('may change between owner and admin, and members come and go', async () => {
    const last = await person(RoleENUM.OWNER);
    const member = await person(RoleENUM.MEMBER);
    await request(httpServer(app)).patch(`/organizations/${orgId}/memberships/${last.roleMembershipId}`).set('Authorization', `Bearer ${last.accessToken}`).send({ roleENUM: RoleENUM.ADMIN }).expect(200);
    await attempt('removed', member, staff).expect(204);
    await attempt('account closed', member, staff).expect(200);
  });

  it('somebody whose account is closed does not count', async () => {
    const [gone, last] = [await person(RoleENUM.ADMIN), await person(RoleENUM.OWNER)];
    await attempt('account closed', gone, staff).expect(200);
    await attempt('removed', last, last).expect(409);
    // The closed account itself can be cleaned up.
    await attempt('removed', gone, last).expect(204);
  });

  it('an account is closed only if none of its organizations would be left alone, deleted ones aside', async () => {
    const other = await newOrg();
    const last = await person(RoleENUM.OWNER);
    await person(RoleENUM.ADMIN);
    const role = (await ds.getRepository(RoleMembership).findOneByOrFail({ roleMembershipId: last.roleMembershipId, organizationId: orgId })).roleId;
    await ds.getRepository(RoleMembership).save({ userId: last.user.userId, organizationId: other, roleId: role, isActive: true });

    const refused = await attempt('account closed', last, staff).expect(409);
    expect(refused.body).toMatchObject({ code: 'LAST_ADMINISTRATOR', organizationIds: [other] });
    await ds.getRepository(Organization).softDelete({ organizationId: other });
    await attempt('account closed', last, staff).expect(200);
  });

  /** Until another query waits for a lock that this transaction holds; false if none ever does. */
  const somebodyWaitsFor = async (em: EntityManager): Promise<boolean> => {
    const [{ pid }] = await em.query<Array<{ pid: number }>>('SELECT pg_backend_pid() AS pid');
    for (let i = 0; i < 40; i++) {
      const waiting = await ds.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`, [pid]);
      if (waiting.length > 0) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };
  const isFree = async (organizationId: string): Promise<boolean> => (await ds.query<unknown[]>(`SELECT 1 FROM "organizations" WHERE "organizationId" = $1 FOR NO KEY UPDATE SKIP LOCKED`, [organizationId])).length === 1;
  /** Close the account while another transaction holds what `hold` took; look at the locks; let go. */
  async function closeWhileHeld(target: BootstrappedUser, hold: (em: EntityManager) => Promise<unknown>, look: () => Promise<void>): Promise<request.Response> {
    let closing!: Promise<request.Response>;
    await ds.transaction(async (em) => {
      await hold(em);
      closing = attempt('account closed', target, staff).then((r) => r);
      expect(await somebodyWaitsFor(em)).toBe(true);
      await look();
    });
    return closing;
  }

  it('an account being closed waits for a membership that is being given to it, and then counts it', async () => {
    const appointed = await person(RoleENUM.ADMIN);
    await person(RoleENUM.OWNER);
    const other = await newOrg();
    const { roleId } = await ds.getRepository(RoleMembership).findOneByOrFail({ roleMembershipId: appointed.roleMembershipId, organizationId: orgId });
    // The only administrator of the other organization, from the moment this commits.
    const give = (em: EntityManager): Promise<unknown> => em.save(RoleMembership, em.create(RoleMembership, { userId: appointed.user.userId, organizationId: other, roleId, isActive: true }));
    const refused = await closeWhileHeld(appointed, give, () => Promise.resolve());
    expect([refused.status, refused.body]).toEqual([409, expect.objectContaining({ code: 'LAST_ADMINISTRATOR', organizationIds: [other] })]);
    expect(await administrators(other)).toBe(1);
  });

  it('locks the user first, and then the organizations in the order of their id, so that two changes cannot block each other for ever', async () => {
    const target = await person(RoleENUM.ADMIN);
    await person(RoleENUM.OWNER);
    const { roleId } = await ds.getRepository(RoleMembership).findOneByOrFail({ roleMembershipId: target.roleMembershipId, organizationId: orgId });
    const ids = [orgId, await newOrg(), await newOrg()].sort();
    for (const organizationId of ids.filter((id) => id !== orgId)) {
      await ds.getRepository(RoleMembership).save({ userId: target.user.userId, organizationId, roleId, isActive: true });
      await person(RoleENUM.OWNER, organizationId);
    }
    // The order in the table is the opposite one.
    for (const organizationId of [...ids].reverse()) await ds.query(`UPDATE "organizations" SET "name" = "name" || '.' WHERE "organizationId" = $1`, [organizationId]);
    const free = async (): Promise<boolean[]> => [await isFree(ids[0]), await isFree(ids[1]), await isFree(ids[2])];

    const user = (em: EntityManager): Promise<unknown> => em.query(`SELECT 1 FROM "users" WHERE "userId" = $1 FOR UPDATE`, [target.user.userId]);
    const first = await closeWhileHeld(target, user, async () => expect(await free()).toEqual([true, true, true]));
    expect(first.status).toBe(200);
    await ds.getRepository(User).update({ userId: target.user.userId }, { isAccountActive: true });

    // Held in the middle: the first is locked already, the last one not yet.
    const middle = (em: EntityManager): Promise<unknown> => em.query(`SELECT 1 FROM "organizations" WHERE "organizationId" = $1 FOR NO KEY UPDATE`, [ids[1]]);
    const second = await closeWhileHeld(target, middle, async () => expect(await free()).toEqual([false, false, true]));
    expect(second.status).toBe(200);
  });

  it.each(WAYS.flatMap((a) => WAYS.map((b) => [a, b] as const)))('of two at once, one %s and one %s, one stays', async (a, b) => {
    for (let i = 0; i < 4; i++) {
      const organizationId = await newOrg();
      const [x, y] = [await person(RoleENUM.OWNER, organizationId), await person(RoleENUM.ADMIN, organizationId)];
      const answers = await Promise.all([attempt(a, x, x, organizationId), attempt(b, y, staff, organizationId)]);
      expect(answers.map((r) => (r.status < 300 ? 'done' : r.status)).sort()).toEqual([409, 'done']);
      expect(await administrators(organizationId)).toBe(1);
    }
  });
});
