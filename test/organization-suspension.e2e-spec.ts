import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Organization, PermissionENUM, PlatformAuditLog, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

/** Who may suspend an organization, and who may lift it (ruling D33, svc-903-02). */
describe('Suspending an organization and lifting it (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let orgId: string;
  let owner: BootstrappedUser;
  let staff: BootstrappedUser;

  const patch = (by: BootstrappedUser, body: object) => request(httpServer(app)).patch(`/organizations/${orgId}`).set('Authorization', `Bearer ${by.accessToken}`).send(body);
  const isActive = async (): Promise<boolean> => (await ds.getRepository(Organization).findOneByOrFail({ organizationId: orgId })).isActive;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    const jwt = module.get(JwtService);
    orgId = (await seedOrgAndFlow(ds)).org.organizationId;
    owner = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.ORGANIZATION_UPDATE], RoleENUM.OWNER);
    staff = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.ORGANIZATION_READ, PermissionENUM.ORGANIZATION_UPDATE]);
  });
  beforeEach(() => patch(staff, { isActive: true }).expect(200));
  afterAll(async () => {
    await ds.getRepository(PlatformAuditLog).delete({ targetOrgId: orgId });
    await deleteBootstrappedUser(ds, owner);
    await deleteBootstrappedUser(ds, staff);
    await deleteSeededOrg(ds, orgId);
    await app.close();
  });

  it('the owner cannot lift a suspension made by staff; staff can', async () => {
    await patch(staff, { isActive: false }).expect(200);
    const refused = await patch(owner, { isActive: true, name: 'Renamed while refused' }).expect(403);
    expect(refused.body).toMatchObject({ code: 'SUSPENDED_BY_STAFF' });
    const org = await ds.getRepository(Organization).findOneByOrFail({ organizationId: orgId });
    expect(org).toMatchObject({ isActive: false });
    expect(org.name).not.toBe('Renamed while refused');

    // The rest of the settings stay open to the owner.
    await patch(owner, { name: 'Renamed' }).expect(200);

    await patch(staff, { isActive: true }).expect(200);
    expect(await isActive()).toBe(true);
  });

  it('the owner can suspend the organization and lift that again', async () => {
    await patch(owner, { isActive: false }).expect(200);
    expect(await isActive()).toBe(false);
    await patch(owner, { isActive: true }).expect(200);
    expect(await isActive()).toBe(true);
  });

  it('a suspension by staff on top of one by the owner is for staff to lift, whatever the owner sends in between', async () => {
    await patch(owner, { isActive: false }).expect(200);
    await patch(staff, { isActive: false }).expect(200);
    await patch(owner, { isActive: false }).expect(200);
    await patch(owner, { isActive: true }).expect(403);
    expect(await isActive()).toBe(false);
  });

  it('staff win when both act at once', async () => {
    for (let i = 0; i < 15; i++) {
      await patch(staff, { isActive: true }).expect(200);
      await patch(owner, { isActive: false }).expect(200);
      await Promise.all([patch(staff, { isActive: false }), patch(owner, { isActive: true })]);
      expect(await isActive()).toBe(false);
    }
  });
});
