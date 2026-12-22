import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, IsNull, Not } from 'typeorm';
import request from 'supertest';
import { Organization, PermissionENUM, PlatformAuditLog, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { deleteSeededOrg } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

/**
 * Whoever creates an organization may name its first owner by email, once
 * (ruling D12, svc-073-05). Every other grant of ADMIN or OWNER by platform
 * staff stays blocked (SVC-SEC-002, membership-privilege-escalation.e2e-spec.ts).
 */
describe('The first owner of an organization (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let staff: BootstrappedUser;
  let memberManager: BootstrappedUser;
  const orgIds: string[] = [];
  const userIds: string[] = [];

  const unique = (): string => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  async function account(fields: Partial<User> = {}): Promise<User> {
    const user = await ds.getRepository(User).save({ emailOrUserName: `owner-${unique()}@e2e.test`, name: 'First Owner', isAccountActive: true, tokenVersion: 1, ...fields });
    userIds.push(user.userId);
    return user;
  }
  const post = (path: string, body: object, by = staff) => request(httpServer(app)).post(path).set('Authorization', `Bearer ${by.accessToken}`).send(body);
  async function createOrg(body: object = {}): Promise<Organization> {
    const org = jsonBody<Organization>(await post('/organizations', { name: `First owner ${unique()}`, ...body }).expect(201));
    orgIds.push(org.organizationId);
    return org;
  }
  const activeRoles = async (organizationId: string): Promise<Array<{ userId: string; role?: string | null }>> => {
    const rows = await ds.getRepository(RoleMembership).find({ where: { organizationId, isActive: true }, relations: { role: true } });
    return rows.map((m) => ({ userId: m.userId, role: m.role.roleENUM }));
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    const jwt = module.get(JwtService);
    staff = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.SUPER_ADMIN_SUPER_ADMIN, PermissionENUM.MEMBERSHIP_MANAGE]);
    memberManager = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.MEMBERSHIP_MANAGE]);
    userIds.push(staff.user.userId, memberManager.user.userId);
  });

  afterAll(async () => {
    for (const organizationId of orgIds) {
      await ds.getRepository(PlatformAuditLog).delete({ targetOrgId: organizationId });
      await ds.getRepository(RoleMembership).delete({ organizationId });
      await deleteSeededOrg(ds, organizationId);
    }
    for (const userId of userIds) {
      await ds.getRepository(RoleMembership).delete({ userId, organizationId: IsNull() });
      await ds.getRepository(PlatformAuditLog).delete({ actorUserId: userId });
      await ds.getRepository(User).delete({ userId });
    }
    await app.close();
  });

  it('is named, whatever the case of the address, while creating the organization, and that is audited', async () => {
    const owner = await account();
    const org = await createOrg({ firstOwnerEmail: owner.emailOrUserName.toUpperCase() });

    expect(await activeRoles(org.organizationId)).toEqual([{ userId: owner.userId, role: RoleENUM.OWNER }]);
    const audit = await ds.getRepository(PlatformAuditLog).findOneByOrFail({ action: 'organization.first_owner.named', targetOrgId: org.organizationId });
    expect(audit).toMatchObject({ actorUserId: staff.user.userId, actorRole: 'SUPER_ADMIN', metadata: { userId: owner.userId } });
  });

  it('can be named later for an organization that never had one, also when that person is a member already', async () => {
    const org = await createOrg();
    const owner = await account();
    await post(`/organizations/${org.organizationId}/memberships`, { userId: owner.userId, roleENUM: RoleENUM.MEMBER }).expect(201);

    await post(`/organizations/${org.organizationId}/first-owner`, { email: owner.emailOrUserName }).expect(201);

    expect(await activeRoles(org.organizationId)).toEqual([{ userId: owner.userId, role: RoleENUM.OWNER }]);
    // Tokens that still carry the old role stop working.
    expect((await ds.getRepository(User).findOneByOrFail({ userId: owner.userId })).tokenVersion).toBe(owner.tokenVersion + 1);
  });

  it('must have an account: otherwise nothing at all is created', async () => {
    const name = `No account ${unique()}`;
    const refused = await post('/organizations', { name, firstOwnerEmail: `nobody-${unique()}@e2e.test` }).expect(422);
    expect(refused.body).toMatchObject({ code: 'FIRST_OWNER_NO_ACCOUNT' });
    expect(await ds.getRepository(Organization).countBy({ name })).toBe(0);

    const closed = await account({ isAccountActive: false });
    await post('/organizations', { name, firstOwnerEmail: closed.emailOrUserName }).expect(422);
    await post('/organizations', { name, firstOwnerEmail: 'not an address' }).expect(400);
    expect(await ds.getRepository(Organization).countBy({ name })).toBe(0);

    // A refusal does not use up the one chance.
    const org = await createOrg();
    await post(`/organizations/${org.organizationId}/first-owner`, { email: closed.emailOrUserName }).expect(422);
    await post(`/organizations/${org.organizationId}/first-owner`, { email: (await account()).emailOrUserName }).expect(201);
  });

  it('cannot be the person who names them, nor anybody else on the platform staff', async () => {
    const org = await createOrg();
    const colleague = await account();
    const superAdmin = await ds.getRepository(Role).findOneByOrFail({ roleENUM: RoleENUM.SUPER_ADMIN });
    await ds.getRepository(RoleMembership).save({ userId: colleague.userId, roleId: superAdmin.roleId, organizationId: null, isActive: true });

    for (const email of [staff.user.emailOrUserName, colleague.emailOrUserName]) {
      const refused = await post(`/organizations/${org.organizationId}/first-owner`, { email }).expect(403);
      expect(refused.body).toMatchObject({ code: 'FIRST_OWNER_IS_STAFF' });
    }
    expect(await activeRoles(org.organizationId)).toEqual([]);
  });

  it('takes the right to create organizations, not just to manage members', async () => {
    const org = await createOrg();
    await post(`/organizations/${org.organizationId}/first-owner`, { email: (await account()).emailOrUserName }, memberManager).expect(403);
  });

  it('is one person when two requests arrive at once', async () => {
    for (let i = 0; i < 5; i++) {
      const org = await createOrg();
      const people = await Promise.all([account(), account(), account(), account()]);
      const answers = await Promise.all(people.map((p) => post(`/organizations/${org.organizationId}/first-owner`, { email: p.emailOrUserName })));
      expect(answers.map((a) => a.status).sort()).toEqual([201, 409, 409, 409]);
      expect(await activeRoles(org.organizationId)).toHaveLength(1);
    }
  });

  it.each(['removed', 'demoted'])('is not named a second time by staff after the owner was %s', async (how) => {
    const owner = await account();
    const org = await createOrg({ firstOwnerEmail: owner.emailOrUserName });
    const { roleMembershipId } = await ds.getRepository(RoleMembership).findOneByOrFail({ organizationId: org.organizationId, userId: owner.userId });
    const membership = `/organizations/${org.organizationId}/memberships/${roleMembershipId}`;
    const as = `Bearer ${staff.accessToken}`;
    if (how === 'removed') await request(httpServer(app)).delete(membership).set('Authorization', as).expect(204);
    else await request(httpServer(app)).patch(membership).set('Authorization', as).send({ roleENUM: RoleENUM.MEMBER }).expect(200);

    const refused = await post(`/organizations/${org.organizationId}/first-owner`, { email: (await account()).emailOrUserName }).expect(409);
    expect(refused.body).toMatchObject({ code: 'FIRST_OWNER_ALREADY_NAMED' });
  });

  it('is not named for an organization whose administrator got there another way', async () => {
    const org = await createOrg();
    const admin = await ds.getRepository(Role).findOneByOrFail({ roleENUM: RoleENUM.ADMIN });
    await ds.getRepository(RoleMembership).save({ userId: (await account()).userId, roleId: admin.roleId, organizationId: org.organizationId, isActive: true });
    await post(`/organizations/${org.organizationId}/first-owner`, { email: (await account()).emailOrUserName }).expect(409);
  });

  it('is not named for an organization that does not exist or was deleted', async () => {
    const email = (await account()).emailOrUserName;
    const org = await createOrg();
    await ds.getRepository(Organization).softDelete({ organizationId: org.organizationId });
    await post(`/organizations/${org.organizationId}/first-owner`, { email }).expect(404);
    await post(`/organizations/01a00000-0000-7000-8000-000000000000/first-owner`, { email }).expect(404);
  });

  it('is the only way: staff still cannot grant ADMIN or OWNER, not even while there is no owner', async () => {
    const org = await createOrg();
    const { userId } = await account();
    for (const roleENUM of [RoleENUM.ADMIN, RoleENUM.OWNER]) await post(`/organizations/${org.organizationId}/memberships`, { userId, roleENUM }).expect(403);
    expect(await ds.getRepository(RoleMembership).countBy({ organizationId: org.organizationId, userId: Not(IsNull()) })).toBe(0);
  });
});
