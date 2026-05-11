import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Alert, FlowRun, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures';

const INTERNAL_TOKEN = 'e2e-internal-token-secret-for-testing';

describe('POST /internal/runs/:flowRunId/terminal (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;

  let orgId: string;
  let flowId: string;
  let flowRunId: string;

  beforeAll(async () => {
    process.env['SVC_INTERNAL_TOKEN'] = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await app.init();
    ds = app.get(DataSource);

    // Seed org + flow + a RUNNING FlowRun fixture.
    const { org, flow } = await seedOrgAndFlow(ds);
    orgId = org.organizationId;
    flowId = flow.flowId;

    const runRepo = ds.getRepository(FlowRun);
    const run = await runRepo.save(
      runRepo.create({
        organizationId: orgId,
        flowId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: (flow as FlowRun['flowSnapshot'] & object) as FlowRun['flowSnapshot'],
      }),
    );
    flowRunId = run.flowRunId;
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, orgId).catch(() => {/* best-effort */});
    await app?.close();
  });

  function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      organizationId: orgId,
      flowId,
      flowName: 'My Flow',
      status: 'FAILED',
      errorType: 'COMPONENT_ERROR',
      errorMessage: 'boom',
      finishedAt: new Date().toISOString(),
      ...overrides,
    };
  }

  it('401 without bearer token', async () => {
    await request(app.getHttpServer())
      .post(`/internal/runs/${flowRunId}/terminal`)
      .send(body())
      .expect(401);
  });

  it('204 with valid token; inserts a RUN_FAILED alert via the listener', async () => {
    await request(app.getHttpServer())
      .post(`/internal/runs/${flowRunId}/terminal`)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .send(body({ status: 'FAILED' }))
      .expect(204);

    // The alert consumer is async via EventEmitter2; poll briefly.
    const alertRepo = ds.getRepository(Alert);
    let alert: Alert | null = null;
    for (let i = 0; i < 20; i++) {
      alert = await alertRepo.findOne({
        where: { organizationId: orgId, sourceId: flowId },
      });
      if (alert) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(alert).not.toBeNull();
    expect(alert?.kind).toBe('RUN_FAILED');
  });

  it('404 when payload organizationId does not match the row', async () => {
    // The controller does findOne({ where: { flowRunId, organizationId } }).
    // A mismatched organizationId means no row is found, which throws
    // NotFoundException (404) — not a validation error (400).
    await request(app.getHttpServer())
      .post(`/internal/runs/${flowRunId}/terminal`)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .send(body({ organizationId: '00000000-0000-0000-0000-000000000000' }))
      .expect(404);
  });

  it('404 when flowRunId does not exist', async () => {
    await request(app.getHttpServer())
      .post(`/internal/runs/00000000-0000-0000-0000-000000000099/terminal`)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .send(body())
      .expect(404);
  });

  it('400 on unknown status string', async () => {
    await request(app.getHttpServer())
      .post(`/internal/runs/${flowRunId}/terminal`)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .send(body({ status: 'WAT' }))
      .expect(400);
  });

  it('204 for SUCCEEDED status', async () => {
    await request(app.getHttpServer())
      .post(`/internal/runs/${flowRunId}/terminal`)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .send(body({ status: 'SUCCEEDED', errorType: null, errorMessage: null }))
      .expect(204);
  });
});
