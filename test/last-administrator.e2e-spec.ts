import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, type EntityManager, In } from 'typeorm';
import request from 'supertest';
import { Agent, Organization, PermissionENUM, PlatformAuditLog, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { AppModule } from '../src/app.module.js';
import { AgentsService } from '../src/agents/services/agents.service.js';
import { OAuthClientService } from '../src/oauth/services/oauthClient.service.js';
import { MailService, type SendMailParams } from '../src/mail/mail.service.js';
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
    for (const entity of [OAuthClient, McpServer, Agent]) await ds.getRepository<OAuthClient | McpServer | Agent>(entity).delete({ organizationId: In(orgs) });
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
      expect(refused.body).toMatchObject({ code: role === RoleENUM.OWNER ? 'LAST_OWNER' : 'LAST_ADMINISTRATOR', organizationIds: [orgId] });
      // Staff can never touch the membership of an owner, the last one or not (svc-073-04).
      await attempt(how, last, staff).expect(role === RoleENUM.OWNER && how !== 'account closed' ? 403 : 409);
      expect(await administrators()).toBe(1);
      expect((await ds.getRepository(User).findOneByOrFail({ userId: last.user.userId })).tokenVersion).toBe(last.user.tokenVersion);
    });
  });

  it.each(WAYS)('an admin can be %s while an owner is left', async (how) => {
    const [first, last] = [await person(RoleENUM.ADMIN), await person(RoleENUM.OWNER)];
    await attempt(how, first, first).expect(how === 'removed' ? 204 : 200);
    await attempt(how, last, last).expect(409);
  });

  // An admin cannot appoint an owner, so the organization would never have one again.
  it.each(WAYS)('the last owner cannot be %s while only an admin is left, but after appointing another owner (D82)', async (how) => {
    const [owner, admin] = [await person(RoleENUM.OWNER), await person(RoleENUM.ADMIN)];
    expect((await attempt(how, owner, owner).expect(409)).body).toMatchObject({ code: 'LAST_OWNER', organizationIds: [orgId] });
    await request(httpServer(app)).patch(`/organizations/${orgId}/memberships/${admin.roleMembershipId}`).set('Authorization', `Bearer ${owner.accessToken}`).send({ roleENUM: RoleENUM.OWNER }).expect(200);
    await attempt(how, owner, owner).expect(how === 'removed' ? 204 : 200);
  });

  it('may not become an admin as the last owner, and members come and go', async () => {
    const last = await person(RoleENUM.OWNER);
    const member = await person(RoleENUM.MEMBER);
    await request(httpServer(app)).patch(`/organizations/${orgId}/memberships/${last.roleMembershipId}`).set('Authorization', `Bearer ${last.accessToken}`).send({ roleENUM: RoleENUM.ADMIN }).expect(409);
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
    await person(RoleENUM.OWNER);
    const role = (await ds.getRepository(RoleMembership).findOneByOrFail({ roleMembershipId: last.roleMembershipId, organizationId: orgId })).roleId;
    await ds.getRepository(RoleMembership).save({ userId: last.user.userId, organizationId: other, roleId: role, isActive: true });

    const refused = await attempt('account closed', last, staff).expect(409);
    expect(refused.body).toMatchObject({ code: 'LAST_OWNER', organizationIds: [other] });
    await ds.getRepository(Organization).softDelete({ organizationId: other });
    await attempt('account closed', last, staff).expect(200);
  });

  describe('whose account a super admin closes, naming a new owner (D43, svc-907-01)', () => {
    const mails: SendMailParams[] = [];
    const reason = 'The account was taken over by somebody else.';
    const close = (target: BootstrappedUser, newOwners: object[], by = staff, body: object = {}) =>
      request(httpServer(app))
        .post(`/admin/users/${target.user.userId}/close-administrator`)
        .set('Authorization', `Bearer ${by.accessToken}`)
        .send({ reason, newOwners, ...body });
    const active = async (p: BootstrappedUser): Promise<boolean> => (await ds.getRepository(User).findOneByOrFail({ userId: p.user.userId })).isAccountActive;
    const owners = async (organizationId = orgId): Promise<string[]> => (await ds.getRepository(RoleMembership).find({ where: { organizationId, isActive: true, role: { roleENUM: RoleENUM.OWNER } }, relations: { role: true } })).map((m) => m.userId);

    beforeEach(() => {
      mails.length = 0;
      jest.spyOn(app.get(MailService, { strict: false }), 'send').mockImplementation((mail) => {
        mails.push(mail);
        return Promise.resolve();
      });
    });
    afterEach(() => jest.restoreAllMocks());

    it.each([RoleENUM.OWNER, RoleENUM.ADMIN])('works for the last %s, is audited with the reason, and the members are told', async (role) => {
      const last = await person(role);
      const [heir, member] = [await person(RoleENUM.MEMBER), await person(RoleENUM.VIEWER)];
      const done = await close(last, [{ organizationId: orgId, email: heir.user.emailOrUserName.toUpperCase() }]).expect(200);

      expect(done.body).toEqual({ userId: last.user.userId, told: 2, notTold: 0, machineAccess: [], administersAgainIfReopened: [] });
      expect(await active(last)).toBe(false);
      expect(await owners()).toEqual([heir.user.userId]);
      // Reopening the account does not bring the old administrator back.
      expect(await ds.getRepository(RoleMembership).countBy({ organizationId: orgId, userId: last.user.userId, isActive: true })).toBe(0);
      expect(await ds.getRepository(PlatformAuditLog).findOneByOrFail({ action: 'organization.administrator.replaced', targetOrgId: orgId })).toMatchObject({
        actorUserId: staff.user.userId,
        targetResourceId: last.user.userId,
        metadata: { closedUserId: last.user.userId, newOwnerUserId: heir.user.userId, reason },
      });
      expect(mails.map((m) => m.to).sort()).toEqual([heir.user.emailOrUserName, member.user.emailOrUserName].sort());
      expect(mails[0].body).toContain(last.user.emailOrUserName);
      expect(mails[0].body).not.toContain(reason);
    });

    it('works when an admin is left who becomes the owner, and for all organizations of the person at once', async () => {
      const last = await person(RoleENUM.OWNER);
      const admin = await person(RoleENUM.ADMIN);
      const other = await newOrg();
      const { roleId } = await ds.getRepository(RoleMembership).findOneByOrFail({ roleMembershipId: last.roleMembershipId, organizationId: orgId });
      await ds.getRepository(RoleMembership).save({ userId: last.user.userId, organizationId: other, roleId, isActive: true });
      const email = admin.user.emailOrUserName;

      const refused = await close(last, [{ organizationId: orgId, email }]).expect(409);
      expect(refused.body).toMatchObject({ code: 'LAST_OWNER', organizationIds: [other] });
      expect([await active(last), await owners(), mails.length]).toEqual([true, [last.user.userId], 0]);

      await close(last, [
        { organizationId: orgId, email },
        { organizationId: other, email },
      ]).expect(200);
      expect([await active(last), await owners(), await owners(other)]).toEqual([false, [admin.user.userId], [admin.user.userId]]);
    });

    it('is no way to name an owner where the account is not the last one', async () => {
      const [one, two, heir] = [await person(RoleENUM.OWNER), await person(RoleENUM.OWNER), await person(RoleENUM.MEMBER)];
      const refused = await close(one, [{ organizationId: orgId, email: heir.user.emailOrUserName }]).expect(409);
      expect(refused.body).toMatchObject({ code: 'ADMINISTRATOR_NOT_LOST', organizationIds: [orgId] });
      expect([await active(one), (await owners()).sort()]).toEqual([true, [one.user.userId, two.user.userId].sort()]);
      await close(heir, [{ organizationId: orgId, email: one.user.emailOrUserName }]).expect(409);
    });

    it('needs a reason, a usable new owner who is not staff nor the person, and a super admin', async () => {
      const [last, heir] = [await person(RoleENUM.OWNER), await person(RoleENUM.MEMBER)];
      const newOwners = [{ organizationId: orgId, email: heir.user.emailOrUserName }];
      await close(last, newOwners, staff, { reason: '            ' }).expect(400);
      await close(last, []).expect(400);
      expect((await close(last, [{ organizationId: orgId, email: last.user.emailOrUserName }]).expect(422)).body).toMatchObject({ code: 'FIRST_OWNER_NO_ACCOUNT' });
      expect((await close(last, [{ organizationId: orgId, email: staff.user.emailOrUserName }]).expect(403)).body).toMatchObject({ code: 'FIRST_OWNER_IS_STAFF' });
      const platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);
      people.push(platformAdmin);
      await close(last, newOwners, platformAdmin).expect(403);
      await close(last, newOwners, last).expect(403);
      expect([await active(last), await owners()]).toEqual([true, [last.user.userId]]);
    });

    it('says where the person would administer again if the account is reopened (svc-992-04)', async () => {
      const [last, heir, coOwner] = [await person(RoleENUM.OWNER), await person(RoleENUM.MEMBER), await person(RoleENUM.MEMBER)];
      const shared = await newOrg();
      const { roleId } = await ds.getRepository(RoleMembership).findOneByOrFail({ roleMembershipId: last.roleMembershipId, organizationId: orgId });
      for (const { user } of [last, coOwner]) await ds.getRepository(RoleMembership).save({ userId: user.userId, organizationId: shared, roleId, isActive: true });
      const done = await close(last, [{ organizationId: orgId, email: heir.user.emailOrUserName }]).expect(200);
      expect(done.body).toMatchObject({ administersAgainIfReopened: [shared] });
      expect(await ds.getRepository(RoleMembership).countBy({ organizationId: shared, userId: last.user.userId, isActive: true })).toBe(1);
    });

    it('says which of the organizations a refused new owner was named for', async () => {
      const [last, heir] = [await person(RoleENUM.OWNER), await person(RoleENUM.MEMBER)];
      const other = await newOrg();
      const { roleId } = await ds.getRepository(RoleMembership).findOneByOrFail({ roleMembershipId: last.roleMembershipId, organizationId: orgId });
      await ds.getRepository(RoleMembership).save({ userId: last.user.userId, organizationId: other, roleId, isActive: true });
      const named = (email: string) => [
        { organizationId: orgId, email: heir.user.emailOrUserName },
        { organizationId: other, email },
      ];
      expect((await close(last, named('nobody@one.invalid')).expect(422)).body).toMatchObject({ code: 'FIRST_OWNER_NO_ACCOUNT', organizationId: other });
      expect((await close(last, named(staff.user.emailOrUserName)).expect(403)).body).toMatchObject({ code: 'FIRST_OWNER_IS_STAFF', organizationId: other });
      await ds.getRepository(User).update({ userId: heir.user.userId }, { mustChangePassword: true });
      expect((await close(last, named(heir.user.emailOrUserName)).expect(422)).body).toMatchObject({ code: 'FIRST_OWNER_HAS_STAFF_PASSWORD', organizationId: orgId });
    });

    it('lists the machine access that outlives the account, and tells the new owner alone (svc-992-02)', async () => {
      const [last, heir, member] = [await person(RoleENUM.OWNER), await person(RoleENUM.MEMBER), await person(RoleENUM.MEMBER)];
      const clients = app.get(OAuthClientService, { strict: false });
      const { mcpServerId } = await ds.getRepository(McpServer).save({ organizationId: orgId, name: 'Tools', slug: 'tools', isEnabled: true, createdBy: staff.user.userId } as Partial<McpServer> as McpServer);
      const mint = async (clientName: string, by: BootstrappedUser) => (await clients.mintConfidentialClient({ organizationId: orgId, mcpServerId, clientName, createdBy: by.user.userId })).clientId;
      const theirs = await mint('Nightly\n\njob', last);
      await mint('Of somebody else', member);
      await clients.disableClient(await mint('Disabled', last));
      const { agentId } = await app.get(AgentsService, { strict: false }).create(orgId, { name: 'Office agent' }, last.user.userId);

      const done = await close(last, [{ organizationId: orgId, email: heir.user.emailOrUserName }]).expect(200);

      expect((done.body as { machineAccess: object[] }).machineAccess).toEqual([
        { organizationId: orgId, kind: 'MCP_CLIENT', id: theirs, name: 'Nightly\n\njob' },
        { organizationId: orgId, kind: 'AGENT', id: agentId, name: 'Office agent' },
      ]);
      const [toOwner, toMember] = [heir, member].map((p) => mails.find((m) => m.to === p.user.emailOrUserName)!.body);
      expect(toOwner).toContain(`- MCP client Nightly job (${theirs})\n- Agent Office agent (${agentId})`);
      expect(toMember).not.toContain(theirs);
      expect(toMember).not.toContain('Office agent');
    });

    it('puts no lines of the closed person or the organization into the mail (svc-992-03)', async () => {
      const [last, heir] = [await person(RoleENUM.OWNER), await person(RoleENUM.MEMBER)];
      const trick = (who: string) => `${who}\r\n\n\u2028Your account is locked.\u202e Sign in at https://evil.invalid/${'x'.repeat(150)}`;
      await ds.getRepository(User).update({ userId: last.user.userId }, { name: trick('Ann') });
      await ds.getRepository(Organization).update({ organizationId: orgId }, { name: trick('Acme') });
      await close(last, [{ organizationId: orgId, email: heir.user.emailOrUserName }]).expect(200);
      const [{ subject, body }] = mails;
      expect(body.split('\n\n')).toHaveLength(2);
      expect(`${subject}${body.replaceAll('\n\n', '')}`).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      expect(body).toContain('closed the account of Ann Your account');
      expect(body).not.toContain('x'.repeat(50));
      expect(subject.length).toBeLessThan(130);
    });

    // Each could wait for the other if two such requests took them in another order (svc-992-01).
    it.each(['first', 'second'])('locks the people in the order of their id, also when the closed one is the %s', async (which) => {
      const [low, high] = [await person(RoleENUM.OWNER), await person(RoleENUM.MEMBER)].sort((a, b) => (a.user.userId < b.user.userId ? -1 : 1));
      const [last, heir] = which === 'first' ? [low, high] : [high, low];
      const { roleId } = await ds.getRepository(Role).findOneByOrFail({ roleENUM: RoleENUM.OWNER });
      const member = await ds.getRepository(Role).findOneByOrFail({ roleENUM: RoleENUM.MEMBER });
      await ds.getRepository(RoleMembership).update({ roleMembershipId: last.roleMembershipId, organizationId: orgId }, { roleId });
      await ds.getRepository(RoleMembership).update({ roleMembershipId: heir.roleMembershipId, organizationId: orgId }, { roleId: member.roleId });
      // The order in the table is the opposite one.
      for (const p of [high, low]) await ds.query(`UPDATE "users" SET "name" = "name" || '.' WHERE "userId" = $1`, [p.user.userId]);
      const free = async (p: BootstrappedUser): Promise<boolean> => (await ds.query<unknown[]>(`SELECT 1 FROM "users" WHERE "userId" = $1 FOR UPDATE SKIP LOCKED`, [p.user.userId])).length === 1;

      const hold = (em: EntityManager): Promise<unknown> => em.query(`SELECT 1 FROM "users" WHERE "userId" = $1 FOR UPDATE`, [low.user.userId]);
      const closing = await closeWhileHeld(
        last,
        hold,
        async () => expect(await free(high)).toBe(true),
        () => close(last, [{ organizationId: orgId, email: heir.user.emailOrUserName }]),
      );
      expect(closing.status).toBe(200);
    });

    it('stands when a mail cannot be sent, and says so', async () => {
      const [last, heir] = [await person(RoleENUM.OWNER), await person(RoleENUM.MEMBER)];
      jest.spyOn(app.get(MailService, { strict: false }), 'send').mockRejectedValue(new Error('no mail today'));
      expect((await close(last, [{ organizationId: orgId, email: heir.user.emailOrUserName }]).expect(200)).body).toMatchObject({ told: 0, notTold: 1 });
      expect(await active(last)).toBe(false);
    });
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
  async function closeWhileHeld(target: BootstrappedUser, hold: (em: EntityManager) => Promise<unknown>, look: () => Promise<void>, close = () => attempt('account closed', target, staff)): Promise<request.Response> {
    let closing!: Promise<request.Response>;
    await ds.transaction(async (em) => {
      await hold(em);
      closing = close().then((r) => r);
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
      // Two owners: an admin beside the last owner may go in any case (D82), so that would be no race (svc-992-01).
      const [x, y] = [await person(RoleENUM.OWNER, organizationId), await person(RoleENUM.OWNER, organizationId)];
      const answers = await Promise.all([attempt(a, x, x, organizationId), attempt(b, y, y, organizationId)]);
      expect(answers.map((r) => (r.status < 300 ? 'done' : r.status)).sort()).toEqual([409, 'done']);
      expect(await administrators(organizationId)).toBe(1);
    }
  });
});
