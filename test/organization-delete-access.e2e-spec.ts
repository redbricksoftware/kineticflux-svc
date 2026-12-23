import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, PlatformAuditLog, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { UserService } from '../src/auth/services/user.service.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

// Runs were refused, but members went on reading and editing what the organization had.
describe('Members of a deleted organization (svc-073-02) (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let orgId: string;
  let otherOrgId: string;
  let member: BootstrappedUser;
  let stranger: BootstrappedUser;
  let staff: BootstrappedUser;

  const flows = (by: BootstrappedUser, organizationId: string) => request(httpServer(app)).get(`/organizations/${organizationId}/flows`).set('Authorization', `Bearer ${by.accessToken}`);

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    const jwt = module.get(JwtService);
    orgId = (await seedOrgAndFlow(ds)).org.organizationId;
    otherOrgId = (await seedOrgAndFlow(ds)).org.organizationId;
    member = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    stranger = await bootstrapTestUser(ds, otherOrgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    const { roleId } = await ds.getRepository(Role).findOneByOrFail({ roleENUM: RoleENUM.ADMIN });
    await ds.getRepository(RoleMembership).save({ userId: member.user.userId, organizationId: otherOrgId, roleId, isActive: true });
    staff = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.ORGANIZATION_READ, PermissionENUM.ORGANIZATION_DELETE]);
  });
  afterAll(async () => {
    await ds.getRepository(PlatformAuditLog).delete({ targetOrgId: orgId });
    await ds.getRepository(RoleMembership).delete({ userId: member.user.userId });
    for (const user of [member, stranger, staff]) await deleteBootstrappedUser(ds, user);
    await deleteSeededOrg(ds, orgId);
    await deleteSeededOrg(ds, otherOrgId);
    await app.close();
  });

  it('lose their token and their rights there, and keep those elsewhere', async () => {
    await flows(member, orgId).expect(200);
    await request(httpServer(app)).delete(`/organizations/${orgId}`).set('Authorization', `Bearer ${staff.accessToken}`).expect(204);

    await flows(member, orgId).expect(401);
    const rights = await app.get(UserService).computeUserPermissions(member.user.userId);
    expect(rights.map(({ organizationId }) => organizationId)).toEqual([otherOrgId]);

    await flows(stranger, otherOrgId).expect(200);
    expect(await ds.getRepository(User).findOneByOrFail({ userId: stranger.user.userId })).toMatchObject({ tokenVersion: stranger.user.tokenVersion });
  });
});
