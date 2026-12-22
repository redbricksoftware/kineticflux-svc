import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { Conversation } from '@kineticflux/shared-dto/conversations/conversation.entity';
import { ChannelKindENUM } from '@kineticflux/shared-dto/enums/conversation.enum';
import { ENTITIES } from '../../app.module.js';
import { installMissingOrgFilterGuard, MissingOrgFilterError } from '../../assist/guards/missing-org-filter.guard.js';
import type { ConversationService } from '../services/conversation.service.js';
import { ConversationInternalController } from './conversation-internal.controller.js';

/**
 * Real-Postgres proof for a defect-class sweep finding discovered alongside the
 * internalRunTerminal/internalRunOwner dev-500 fix: `orgFromRun` (private
 * helper backing window/append/summary) resolved its FlowRun row by flowRunId
 * ALONE with no organizationId predicate and no `@cross-org` marker — the exact
 * same shape that made the runner's terminal POST 500 in dev. Fixed by adding
 * the `comment: '@cross-org: ...'` FindOneOptions field (the same technique
 * already used by budget-check / resolve-tier / resolveCredentialsEnvelopeForRun
 * / resolveSecretsForRun in this codebase).
 *
 * Run via `npm run test:int`.
 */
describe('ConversationInternalController — @cross-org sweep fix (real DB, dev org-filter guard installed)', () => {
  let moduleRef: TestingModule;
  let flowRunRepo: Repository<FlowRun>;
  let orgRepo: Repository<Organization>;
  let flowRepo: Repository<Flow>;
  let convoRepo: Repository<Conversation>;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: process.env.DB_HOST ?? 'localhost',
          port: Number(process.env.DB_PORT ?? 5432),
          username: process.env.DB_USER ?? 'postgres',
          password: process.env.DB_PASSWORD ?? 'postgres',
          database: process.env.DB_NAME ?? 'kineticflux_svc_test',
          entities: ENTITIES,
          synchronize: false,
          logging: false,
        }),
        TypeOrmModule.forFeature([FlowRun, Organization, Flow, Conversation]),
      ],
    }).compile();

    flowRunRepo = moduleRef.get(getRepositoryToken(FlowRun));
    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    flowRepo = moduleRef.get(getRepositoryToken(Flow));
    convoRepo = moduleRef.get(getRepositoryToken(Conversation));

    installMissingOrgFilterGuard(moduleRef.get<DataSource>(getDataSourceToken()));
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  async function seedOrgFlowRun(): Promise<{ orgId: string; flowId: string; flowRunId: string }> {
    const org = await orgRepo.save(orgRepo.create({ name: 'convo-org', slug: `convo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }));
    const flow = await flowRepo.save(flowRepo.create({ organizationId: org.organizationId, name: 'convo-flow', isActive: true }));
    const run = await flowRunRepo.save(
      flowRunRepo.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      }),
    );
    return { orgId: org.organizationId, flowId: flow.flowId, flowRunId: run.flowRunId };
  }

  async function teardown(ids: { orgId: string; flowId: string; flowRunId: string }): Promise<void> {
    await convoRepo.delete({ organizationId: ids.orgId });
    await flowRunRepo.delete({ flowRunId: ids.flowRunId, organizationId: ids.orgId });
    await flowRepo.delete({ flowId: ids.flowId, organizationId: ids.orgId });
    await orgRepo.delete({ organizationId: ids.orgId });
  }

  it('RED (pre-fix query shape): findOne({where:{flowRunId}}) throws MissingOrgFilterError under the dev guard', async () => {
    const seed = await seedOrgFlowRun();
    try {
      await expect(flowRunRepo.findOne({ where: { flowRunId: seed.flowRunId }, select: { flowRunId: true, organizationId: true, flowId: true } })).rejects.toThrow(MissingOrgFilterError);
    } finally {
      await teardown(seed);
    }
  });

  describe('GREEN: fixed controller (findOne + @cross-org comment marker)', () => {
    let controller: ConversationInternalController;
    let conversations: { loadWindow: jest.Mock; append: jest.Mock; saveSummary: jest.Mock };

    beforeEach(() => {
      conversations = {
        loadWindow: jest.fn().mockResolvedValue({ conversationId: '', summary: null, summarizedThroughSeq: 0, messages: [], hasMore: false }),
        append: jest.fn().mockResolvedValue({ conversationId: randomUUID(), appendedSeqs: [1] }),
        saveSummary: jest.fn().mockResolvedValue(undefined),
      };
      // RES-SVC-12r/13r: the ctor gained a primary FlowRun repo (read-your-writes
      // fallback) and the shared Redis client (append idempotency). This spec
      // exercises the real replica against a live DB, so the primary is the same
      // repo — findWithReplicaFallback then correctly skips the second query.
      // Redis is stubbed to "no key claimed" so append behaves as it always did.
      const redisStub = { set: jest.fn().mockResolvedValue('OK'), get: jest.fn().mockResolvedValue(null), del: jest.fn().mockResolvedValue(1) };
      controller = new ConversationInternalController(conversations as unknown as ConversationService, flowRunRepo, flowRunRepo, convoRepo, redisStub as never);
    });

    it('window() resolves org via orgFromRun without MissingOrgFilterError and forwards it to ConversationService', async () => {
      const seed = await seedOrgFlowRun();
      try {
        await controller.window({ sessionId: 's1', flowId: seed.flowId, flowRunId: seed.flowRunId, n: 10, order: 'DESC' });
        expect(conversations.loadWindow).toHaveBeenCalledWith(expect.objectContaining({ organizationId: seed.orgId, flowId: seed.flowId, sessionId: 's1' }));
        await controller.window({ sessionId: 's1', flowId: seed.flowId, flowRunId: seed.flowRunId, n: 10, order: 'ASC', afterSeq: 0 });
        expect(conversations.loadWindow).toHaveBeenLastCalledWith(expect.objectContaining({ afterSeq: 0 }));
      } finally {
        await teardown(seed);
      }
    });

    it('append() resolves org via orgFromRun without MissingOrgFilterError and forwards it to ConversationService', async () => {
      const seed = await seedOrgFlowRun();
      try {
        await controller.append({
          sessionId: 's1',
          flowId: seed.flowId,
          flowRunId: seed.flowRunId,
          channelKind: ChannelKindENUM.HTTP,
          channelRef: {},
          messages: [],
        });
        expect(conversations.append).toHaveBeenCalledWith(expect.objectContaining({ organizationId: seed.orgId }));
      } finally {
        await teardown(seed);
      }
    });

    it('summary() resolves org via BOTH orgFromRun and orgFromConversation without MissingOrgFilterError', async () => {
      const seed = await seedOrgFlowRun();
      const convo = await convoRepo.save(
        convoRepo.create({
          organizationId: seed.orgId,
          flowId: seed.flowId,
          sessionId: 's1',
          channelKind: ChannelKindENUM.HTTP,
        }),
      );
      try {
        await controller.summary({ conversationId: convo.conversationId, flowRunId: seed.flowRunId, summary: 'a rolling summary', summarizedThroughSeq: 3 });
        expect(conversations.saveSummary).toHaveBeenCalledWith(expect.objectContaining({ organizationId: seed.orgId, conversationId: convo.conversationId }));
      } finally {
        await teardown(seed);
      }
    });
  });
});
