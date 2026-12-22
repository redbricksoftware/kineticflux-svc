import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import type { OrgMembershipPage } from '../src/organization/services/membership.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

/** GET /organizations/:orgId/memberships: search, role filter and pages (svc-908-01). */
describe('The members of an organization (e2e)', () => {
  const stamp = Date.now();
  let app: INestApplication;
  let ds: DataSource;
  let org: SeededFixture;
  let other: SeededFixture;
  let owner: BootstrappedUser;
  const userIds: string[] = [];

  const list = (query: Record<string, string | number> = {}): request.Test => request(httpServer(app)).get(`/organizations/${org.org.organizationId}/memberships`).set('Authorization', `Bearer ${owner.accessToken}`).query(query);
  const page = async (query: Record<string, string | number> = {}): Promise<OrgMembershipPage> => jsonBody<OrgMembershipPage>(await list(query).expect(200));
  const names = async (query: Record<string, string | number>): Promise<string[]> => (await page(query)).items.map((m) => m.user.name);
  const member = async (organizationId: string, name: string, email: string, roleENUM: RoleENUM, isActive = true): Promise<void> => {
    const user = await ds.getRepository(User).save({ emailOrUserName: `${email}-${stamp}@e2e.test`, name, isAccountActive: true, tokenVersion: 0 });
    userIds.push(user.userId);
    const { roleId } = await ds.getRepository(Role).findOneByOrFail({ roleENUM });
    await ds.getRepository(RoleMembership).save({ userId: user.userId, organizationId, roleId, isActive });
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    org = await seedOrgAndFlow(ds);
    other = await seedOrgAndFlow(ds);
    owner = await bootstrapTestUser(ds, org.org.organizationId, module.get(JwtService), [PermissionENUM.MEMBERSHIP_MANAGE], RoleENUM.OWNER);
    const { organizationId } = org.org;
    await member(organizationId, 'Ada 100%', 'ada', RoleENUM.ADMIN);
    await member(organizationId, 'Ada 1000', 'countess', RoleENUM.MEMBER);
    await member(organizationId, 'Zoe', 'zoe_x', RoleENUM.MEMBER);
    await member(organizationId, 'Aaron', 'removed', RoleENUM.MEMBER, false);
    for (let i = 0; i < 20; i++) await member(organizationId, 'Same Name', `same-${i}`, RoleENUM.VIEWER);
    await member(other.org.organizationId, 'Ada Elsewhere', 'elsewhere', RoleENUM.ADMIN);
  });
  afterAll(async () => {
    for (const userId of userIds) {
      await ds.getRepository(RoleMembership).delete({ userId });
      await ds.getRepository(User).delete({ userId });
    }
    await deleteBootstrappedUser(ds, owner);
    for (const { org: seeded } of [org, other]) await deleteSeededOrg(ds, seeded.organizationId);
    await app.close();
  });

  it('come in pages of 20 with the total, active ones first, and only from this organization', async () => {
    const first = await page();
    const total = await ds.getRepository(RoleMembership).countBy({ organizationId: org.org.organizationId });
    expect(first).toMatchObject({ total, page: 1, pageSize: 20 });
    expect(first.items).toHaveLength(20);
    const second = await page({ page: 2 });
    expect(second.items).toHaveLength(total - 20);
    expect(second.items.at(-1)).toMatchObject({ user: { name: 'Aaron' }, isActive: false });
    const ids = [...first.items, ...second.items].map((m) => m.roleMembershipId);
    expect(new Set(ids).size).toBe(total);
    expect((await page({ page: 3 })).items).toEqual([]);
  });

  it('are found by a part of their name or address, taken literally', async () => {
    expect(await names({ search: 'ADA' })).toEqual(['Ada 100%', 'Ada 1000']);
    expect(await names({ search: '100%' })).toEqual(['Ada 100%']);
    expect(await names({ search: 'zoe_' })).toEqual(['Zoe']);
    expect(await names({ search: 'countess' })).toEqual(['Ada 1000']);
    expect(await names({ search: "'; --" })).toEqual([]);
  });

  it('can be filtered by role, together with a search', async () => {
    const admins = await page({ role: RoleENUM.ADMIN });
    expect(admins.items).toEqual([expect.objectContaining({ user: expect.objectContaining({ name: 'Ada 100%', emailOrUserName: `ada-${stamp}@e2e.test` }) as unknown, role: expect.objectContaining({ roleENUM: 'ADMIN' }) as unknown })]);
    expect(await page({ role: RoleENUM.VIEWER, pageSize: 1 })).toMatchObject({ total: 20, pageSize: 1 });
    expect(await names({ role: RoleENUM.MEMBER, search: 'ada' })).toEqual(['Ada 1000']);
  });

  it('are never sent all at once, whatever is asked for', async () => {
    const refused: Array<Record<string, string | number>> = [{ pageSize: 201 }, { pageSize: 0 }, { page: 0 }, { page: 1e21 }, { role: 'SUPER_ADMIN' }, { search: 'x'.repeat(256) }, { nonsense: 1 }];
    for (const query of refused) await list(query).expect(400);
  });
});
