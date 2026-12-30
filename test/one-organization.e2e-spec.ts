import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Organization, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

/** All other suites run with ALLOW_MULTIPLE_ORGANIZATIONS=true (setup-env-vars.ts). */
describe('One organization per installation (e2e)', () => {
  const setting = process.env.ALLOW_MULTIPLE_ORGANIZATIONS;
  let app: INestApplication;
  let ds: DataSource;
  const orgIds: string[] = [];
  let staff: BootstrappedUser;
  let member: BootstrappedUser;

  const get = (path: string, by: BootstrappedUser) => request(httpServer(app)).get(path).set('Authorization', `Bearer ${by.accessToken}`);

  beforeAll(async () => {
    delete process.env.ALLOW_MULTIPLE_ORGANIZATIONS;
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    const jwt = module.get(JwtService);
    for (let i = 0; i < 2; i++) orgIds.push((await seedOrgAndFlow(ds)).org.organizationId);
    staff = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.SUPER_ADMIN_SUPER_ADMIN]);
    member = await bootstrapTestUser(ds, orgIds[1], jwt, [PermissionENUM.ORGANIZATION_READ], RoleENUM.ADMIN);
  });
  afterAll(async () => {
    process.env.ALLOW_MULTIPLE_ORGANIZATIONS = setting;
    for (const user of [staff, member]) await deleteBootstrappedUser(ds, user);
    for (const id of orgIds) await deleteSeededOrg(ds, id);
    await app.close();
  });

  it('refuses another one with a code and says what to do', async () => {
    const name = `Another ${Date.now()}`;
    const refused = await request(httpServer(app)).post('/organizations').set('Authorization', `Bearer ${staff.accessToken}`).send({ name }).expect(409);
    expect(refused.body).toMatchObject({ code: 'SINGLE_ORGANIZATION_ONLY', message: expect.stringContaining('Use the existing organization') as string });
    expect(await ds.getRepository(Organization).countBy({ name })).toBe(0);
  });

  it('tells who may create organizations that this is not possible, and nobody else', async () => {
    const told = await get('/organizations/creation', staff).expect(200);
    expect(told.body).toEqual({ multipleAllowed: false, available: false });
    await get('/organizations/creation', member).expect(403);
  });

  it('keeps those that exist already working', async () => {
    await get(`/organizations/${orgIds[1]}`, member).expect(200);
  });
});
