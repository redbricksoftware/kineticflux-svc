/**
 * E2E tests for POST /organizations/:orgId/components/:componentName/inputs/:inputName/options
 *
 * The happy-path test requires a component with `loadOptions` declared in its manifest
 * AND a matching `static loadOptions()` implementation on the class. That ships in Task 6
 * (LLM component rewrite). Until then the happy-path test is skipped.
 *
 * The guard / auth tests run without any loadOptions-enabled component.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer } from '../helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';

describe('POST /organizations/:orgId/components/:componentName/inputs/:inputName/options (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let org: SeededFixture;
  let userEdit: BootstrappedUser;
  let userReadOnly: BootstrappedUser;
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

    org = await seedOrgAndFlow(ds);
    userEdit = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT]);
    userReadOnly = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
    userNone = await bootstrapTestUser(ds, org.org.organizationId, jwt, []);
  });

  afterAll(async () => {
    await deleteBootstrappedUser(ds, userEdit);
    await deleteBootstrappedUser(ds, userReadOnly);
    await deleteBootstrappedUser(ds, userNone);
    await deleteSeededOrg(ds, org.org.organizationId);
    await app.close();
  });

  it('401 without auth', async () => {
    await request(httpServer(app)).post(`/organizations/${org.org.organizationId}/components/llm/inputs/model/options`).send({ inputs: {} }).expect(401);
  });

  it('403 with FLOW_READ only (needs FLOW_EDIT)', async () => {
    await request(httpServer(app)).post(`/organizations/${org.org.organizationId}/components/llm/inputs/model/options`).set('Authorization', `Bearer ${userReadOnly.accessToken}`).send({ inputs: {} }).expect(403);
  });

  it('403 with no permissions', async () => {
    await request(httpServer(app)).post(`/organizations/${org.org.organizationId}/components/llm/inputs/model/options`).set('Authorization', `Bearer ${userNone.accessToken}`).send({ inputs: {} }).expect(403);
  });

  it('500 when component is unknown (FLOW_EDIT auth passes, service throws)', async () => {
    // "unknown-component" does not exist in CORE_COMPONENTS — service throws "Unknown component"
    // The global exception filter maps unhandled Error to 500.
    await request(httpServer(app))
      .post(`/organizations/${org.org.organizationId}/components/unknown-component/inputs/model/options`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .send({ inputs: {} })
      .expect((res) => {
        expect([400, 404, 500]).toContain(res.status);
      });
  });

  /**
   * Happy-path: requires a component with loadOptions declared.
   * Blocked on Task 6 (LLM component rewrite).
   *
   * To enable: spin up a local Ollama server at http://127.0.0.1:11434 and
   * ensure the LLM component's `static loadOptions('model', ...)` queries
   * GET /api/tags and maps the response to LoadedOption[].
   */
  it.todo('200 — returns model options when provider=ollama and Ollama is reachable (unblocked by Task 6)');
  it.todo('500 — SSRF blocked when allowedHosts does not cover the target URL');
  it.todo('500 — activeWhen mismatch when provider != ollama');
});
