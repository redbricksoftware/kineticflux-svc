import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { ALL_MANIFESTS } from '../../src/catalog/catalog.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { ComponentKindENUM } from '@kineticflux/shared-dto/enums/componentKind.enum';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto/components/component.dto';
import { AppModule } from '../../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';

describe('GET /organizations/:orgId/components (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let orgA: SeededFixture;
  let orgB: SeededFixture;
  let userReadA: BootstrappedUser;
  let userReadB: BootstrappedUser;
  let userNone: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    orgA = await seedOrgAndFlow(ds);
    orgB = await seedOrgAndFlow(ds);
    userReadA = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
    userReadB = await bootstrapTestUser(ds, orgB.org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
    userNone = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, []);
  });

  afterAll(async () => {
    await deleteBootstrappedUser(ds, userReadA);
    await deleteBootstrappedUser(ds, userReadB);
    await deleteBootstrappedUser(ds, userNone);
    await deleteSeededOrg(ds, orgA.org.organizationId);
    await deleteSeededOrg(ds, orgB.org.organizationId);
    await app.close();
  });

  it('401 without auth', async () => {
    await request(httpServer(app)).get(`/organizations/${orgA.org.organizationId}/components`).expect(401);
  });

  it('403 with auth but missing FLOW_READ', async () => {
    await request(httpServer(app)).get(`/organizations/${orgA.org.organizationId}/components`).set('Authorization', `Bearer ${userNone.accessToken}`).expect(403);
  });

  it('200 with FLOW_READ — returns ALL_MANIFESTS shape with cache header', async () => {
    const res = await request(httpServer(app)).get(`/organizations/${orgA.org.organizationId}/components`).set('Authorization', `Bearer ${userReadA.accessToken}`).expect(200);

    const body = jsonBody<ComponentManifestDTO[]>(res);
    expect(body).toHaveLength(ALL_MANIFESTS.length);
    const first = body[0];
    expect(typeof first.componentId).toBe('string');
    expect(typeof first.vendor).toBe('string');
    expect(typeof first.category).toBe('string');
    expect(Array.isArray(first.inputs)).toBe(true);
    expect(Array.isArray(first.outputs)).toBe(true);
    expect(res.headers['cache-control']).toBe('private, max-age=300');
  });

  it('serves error-port-augmented manifests: every ACTION carries __error__ (W1)', async () => {
    const res = await request(httpServer(app)).get(`/organizations/${orgA.org.organizationId}/components`).set('Authorization', `Bearer ${userReadA.accessToken}`).expect(200);
    const body = jsonBody<ComponentManifestDTO[]>(res);
    const actions = body.filter((m) => m.kind === ComponentKindENUM.ACTION);
    expect(actions.length).toBeGreaterThan(0);
    const missing = actions.filter((m) => !m.outputs.some((o) => o.type === 'HANDLE' && o.errorPort === true));
    expect(missing.map((m) => m.componentId)).toEqual([]);
    // TRIGGER/TERMINATOR manifests must NOT gain one.
    const nonActions = body.filter((m) => m.kind !== ComponentKindENUM.ACTION);
    expect(nonActions.some((m) => m.outputs.some((o) => o.type === 'HANDLE' && o.errorPort === true))).toBe(false);
  });

  it('returns identical body across two different orgs', async () => {
    const r1 = await request(httpServer(app)).get(`/organizations/${orgA.org.organizationId}/components`).set('Authorization', `Bearer ${userReadA.accessToken}`).expect(200);
    const r2 = await request(httpServer(app)).get(`/organizations/${orgB.org.organizationId}/components`).set('Authorization', `Bearer ${userReadB.accessToken}`).expect(200);
    expect(jsonBody<ComponentManifestDTO[]>(r1)).toEqual(jsonBody<ComponentManifestDTO[]>(r2));
  });
});
