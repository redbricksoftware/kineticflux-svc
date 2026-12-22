import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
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
      for (const by of [last, staff]) {
        const refused = await attempt(how, last, by).expect(409);
        expect(refused.body).toMatchObject({ code: 'LAST_ADMINISTRATOR' });
      }
      expect(await administrators()).toBe(1);
      expect((await ds.getRepository(User).findOneByOrFail({ userId: last.user.userId })).tokenVersion).toBe(last.user.tokenVersion);
    });
  });

  it.each(WAYS)('an owner can be %s while an admin is left, and the other way round', async (how) => {
    const [owner, admin, second] = [await person(RoleENUM.OWNER), await person(RoleENUM.ADMIN), await person(RoleENUM.ADMIN)];
    await attempt(how, owner, admin).expect(how === 'removed' ? 204 : 200);
    // Whoever is left can appoint a new owner.
    await request(httpServer(app)).patch(`/organizations/${orgId}/memberships/${second.roleMembershipId}`).set('Authorization', `Bearer ${admin.accessToken}`).send({ roleENUM: RoleENUM.OWNER }).expect(200);
    await attempt(how, admin, staff).expect(how === 'removed' ? 204 : 200);
    await attempt(how, second, staff).expect(409);
  });

  it('may change between owner and admin, and members come and go', async () => {
    const last = await person(RoleENUM.OWNER);
    const member = await person(RoleENUM.MEMBER);
    await request(httpServer(app)).patch(`/organizations/${orgId}/memberships/${last.roleMembershipId}`).set('Authorization', `Bearer ${last.accessToken}`).send({ roleENUM: RoleENUM.ADMIN }).expect(200);
    await attempt('removed', member, staff).expect(204);
    await attempt('account closed', member, staff).expect(200);
  });

  it('somebody whose account is closed does not count', async () => {
    const [gone, last] = [await person(RoleENUM.OWNER), await person(RoleENUM.ADMIN)];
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

  it.each(WAYS.flatMap((a) => WAYS.map((b) => [a, b] as const)))('of two at once, one %s and one %s, one stays', async (a, b) => {
    for (let i = 0; i < 4; i++) {
      const organizationId = await newOrg();
      const [x, y] = [await person(RoleENUM.OWNER, organizationId), await person(RoleENUM.ADMIN, organizationId)];
      const answers = await Promise.all([attempt(a, x, staff, organizationId), attempt(b, y, staff, organizationId)]);
      expect(answers.map((r) => (r.status < 300 ? 'done' : r.status)).sort()).toEqual([409, 'done']);
      expect(await administrators(organizationId)).toBe(1);
    }
  });
});
