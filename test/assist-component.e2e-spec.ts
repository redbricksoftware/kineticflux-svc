import { randomUUID } from 'node:crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { ALL_MANIFESTS } from '@kineticflux/runner';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { ComponentAssistService } from '../src/component-assist/services/component-assist.service.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { FakeAnthropic, stop, toolUse } from './helpers/anthropic-mock.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';

/**
 * End-to-end coverage for the per-vertex Assist surface.
 *
 *  - Happy path: a vertex on an assist-enabled component receives a proposal
 *    via SSE and NO rows land in `assist_conversation` / `assist_message`
 *    (popover is intentionally ephemeral).
 *  - Cross-org: a vertex that exists in another org's flow returns 404.
 *  - Disabled: a vertex on a component with `assistEnabled: false` returns 404.
 *
 * For the disabled case we override the `'ComponentsService'` string-token
 * binding. The real ComponentService loads manifests from `ALL_MANIFESTS`
 * (none of which set `assistEnabled` explicitly), so we wrap it to flip the
 * flag for one component on demand.
 */

// Use a real registered componentId for the happy path so manifest resolution
// goes through the production path. Pick one with at least one input.
const ENABLED_COMPONENT = ALL_MANIFESTS.find((m) => m.inputs.length > 0)!;
const ENABLED_COMPONENT_ID = ENABLED_COMPONENT.componentId;
const ENABLED_INPUT_NAME = ENABLED_COMPONENT.inputs[0].name;

// For the disabled scenario we'll mark this same componentId disabled via a
// service override on a per-suite basis. Disabled assertions use a separate
// vertex on the same flow.
let listManifestsOverride: 'enabled' | 'disabled' = 'enabled';

const componentsServiceStub = {
  listManifests: () => {
    if (listManifestsOverride === 'disabled') {
      return ALL_MANIFESTS.map((m) => (m.componentId === ENABLED_COMPONENT_ID ? { ...m, assistEnabled: false } : m));
    }
    return ALL_MANIFESTS;
  },
};

describe('Component Assist (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let anthropic: FakeAnthropic;

  const seededOrgs: string[] = [];
  const seededUsers: BootstrappedUser[] = [];

  async function seedScenarioWithVertex(): Promise<{
    orgId: string;
    flowId: string;
    token: string;
    vertexId: string;
  }> {
    const vertexId = randomUUID();
    const fixture = await seedOrgAndFlow(ds, {
      flowGraph: {
        nodes: [
          {
            id: vertexId,
            type: 'component',
            position: { x: 0, y: 0 },
            data: { componentId: ENABLED_COMPONENT_ID, config: {} },
          },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    });
    seededOrgs.push(fixture.org.organizationId);
    const editor = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    seededUsers.push(editor);
    return {
      orgId: fixture.org.organizationId,
      flowId: fixture.flow.flowId,
      token: editor.accessToken,
      vertexId,
    };
  }

  beforeAll(async () => {
    const moduleBuilder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn().mockResolvedValue(undefined),
        read: jest.fn().mockResolvedValue('value'),
        delete: jest.fn().mockResolvedValue(undefined),
        kvCurrentVersion: jest.fn().mockResolvedValue(1),
        kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
        // VaultPolicyProvisionerService.onApplicationBootstrap calls writePolicy
        writePolicy: jest.fn().mockResolvedValue(undefined),
      })
      // Override the string-token binding ComponentAssistService consumes so
      // we can flip `assistEnabled` on demand. Real ComponentService stays
      // intact for all other modules.
      .overrideProvider('ComponentsService')
      .useValue(componentsServiceStub)
      // Bypass AssistConfigService for the popover surface — production
      // resolution requires an AssistPlatformConfig row + Vault key, which is
      // covered by the assist-config e2e suite. Here we only want to verify
      // the popover dispatch loop and SSE wiring.
      .overrideProvider(AssistConfigService)
      .useValue({
        resolveForOrg: jest.fn().mockResolvedValue({
          status: 'OK',
          provider: 'ANTHROPIC',
          modelId: 'claude-opus-5-6',
          apiKey: 'sk-test',
        }),
      });

    const module = await moduleBuilder.compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    anthropic = new FakeAnthropic();
    app.get(ComponentAssistService).setProviderForTest(new AnthropicProvider(anthropic as never));
  }, 60_000);

  afterAll(async () => {
    for (const u of seededUsers) {
      try {
        await deleteBootstrappedUser(ds, u);
      } catch {
        /* best-effort */
      }
    }
    for (const orgId of seededOrgs) {
      try {
        await ds.getRepository(AssistMessage).delete({ organizationId: orgId });
        await ds.getRepository(AssistConversation).delete({ organizationId: orgId });
        await deleteSeededOrg(ds, orgId);
      } catch {
        /* best-effort */
      }
    }
    await app.close();
  });

  beforeEach(() => {
    anthropic.reset();
    listManifestsOverride = 'enabled';
  });

  it('returns a proposal via SSE; no rows in assist_conversation/message', async () => {
    const { orgId, flowId, token, vertexId } = await seedScenarioWithVertex();
    anthropic.enqueue([
      toolUse('tu-1', 'propose_config_update', {
        patch: { [ENABLED_INPUT_NAME]: 'https://example.com' },
        rationale: 'docs example',
      }),
      stop(),
    ]);

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/component-assist/stream`).set('Authorization', `Bearer ${token}`).send({ vertexId, userPrompt: 'set the field' });

    // SSE responses surface as 201 (POST default) — what matters is the body.
    expect(res.status).toBe(201);
    expect(res.text).toContain('event: tool-call');
    expect(res.text).toContain('event: tool-result');
    expect(res.text).toContain('event: done');

    // Popover is intentionally ephemeral — no persisted conversation/message
    // rows for this org's flow.
    const convRows = await ds.getRepository(AssistConversation).find({ where: { organizationId: orgId, flowId } });
    expect(convRows).toHaveLength(0);
    const msgRows = await ds.getRepository(AssistMessage).find({ where: { organizationId: orgId } });
    expect(msgRows).toHaveLength(0);
  });

  it('cross-org vertexId → 404', async () => {
    const a = await seedScenarioWithVertex();
    const b = await seedScenarioWithVertex();

    // Actor in org A targets a vertex on a flow that lives in org B. The
    // org-scoped FlowService.findOne short-circuits with NotFoundException.
    const res = await request(httpServer(app)).post(`/organizations/${a.orgId}/flows/${b.flowId}/component-assist/stream`).set('Authorization', `Bearer ${a.token}`).send({ vertexId: b.vertexId, userPrompt: 'x' });

    expect(res.status).toBe(404);
  });

  it('vertex with assistEnabled: false → 404', async () => {
    const { orgId, flowId, token, vertexId } = await seedScenarioWithVertex();
    listManifestsOverride = 'disabled';

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/component-assist/stream`).set('Authorization', `Bearer ${token}`).send({ vertexId, userPrompt: 'x' });

    expect(res.status).toBe(404);
  });
});
