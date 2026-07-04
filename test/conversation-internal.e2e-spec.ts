/**
 * ConversationInternalController real-DB e2e suite
 *
 * Tests the HTTP surface for the internal conversation endpoints:
 *   POST /internal/conversations/window   (InternalRunnerGuard)
 *   POST /internal/conversations/append   (InternalRunnerGuard)
 *   POST /internal/conversations/summary  (InternalRunnerGuard)
 *
 * Coverage:
 *   - 401 without bearer token (guard blocks)
 *   - 401 with wrong bearer token (guard blocks)
 *   - POST append: valid signed request seeds a conversation row; response
 *     has conversationId + appendedSeqs; org is resolved from FlowRun (not body)
 *   - POST window: valid signed request returns the window for the seeded conversation
 *   - POST summary: valid signed request persists the summary
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FlowRun, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { Conversation } from '@kineticflux/shared-dto/conversations/conversation.entity';
import { ConversationMessage } from '@kineticflux/shared-dto/conversations/conversationMessage.entity';
import { ChannelKindENUM, ConversationRoleENUM } from '@kineticflux/shared-dto/enums/conversation.enum';
import { DataSource } from 'typeorm';
import request from 'supertest';
import express from 'express';
import { AppModule } from '../src/app.module.js';
import { httpServer, internalHmacHeaders, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';

const INTERNAL_TOKEN = 'e2e-internal-token-secret-for-testing';
const WRONG_TOKEN = 'wrong-token-that-should-fail';

/** Delete all conversations (+ cascade messages) scoped to an org before other teardown. */
async function deleteOrgConversations(ds: DataSource, organizationId: string): Promise<void> {
  await ds.getRepository(ConversationMessage).delete({ organizationId });
  await ds.getRepository(Conversation).delete({ organizationId });
}

describe('ConversationInternalController (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;

  let orgId: string;
  let flowId: string;
  let flowRunId: string;

  beforeAll(async () => {
    process.env['SVC_INTERNAL_TOKEN'] = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    // Install rawBody capture so InternalRunnerGuard can verify the v2 HMAC body-binding.
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();

    ds = app.get(DataSource);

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
        flowSnapshot: flow as unknown as FlowRun['flowSnapshot'],
      }),
    );
    flowRunId = run.flowRunId;
  });

  afterAll(async () => {
    await deleteOrgConversations(ds, orgId).catch(() => {
      /* best-effort */
    });
    await deleteSeededOrg(ds, orgId).catch(() => {
      /* best-effort */
    });
    await app?.close();
  });

  // ── Auth guard tests ───────────────────────────────────────────────────────

  describe('POST /internal/conversations/append — auth guard', () => {
    const path = '/internal/conversations/append';

    it('401 with no Authorization header', async () => {
      const body = {
        sessionId: 'test-session',
        flowId,
        flowRunId,
        channelKind: ChannelKindENUM.HTTP,
        channelRef: {},
        messages: [{ role: ConversationRoleENUM.USER, text: 'hello' }],
      };
      await request(httpServer(app)).post(path).send(body).expect(401);
    });

    it('401 with wrong bearer token (no HMAC headers)', async () => {
      const body = {
        sessionId: 'test-session',
        flowId,
        flowRunId,
        channelKind: ChannelKindENUM.HTTP,
        channelRef: {},
        messages: [{ role: ConversationRoleENUM.USER, text: 'hello' }],
      };
      await request(httpServer(app)).post(path).set('Authorization', `Bearer ${WRONG_TOKEN}`).send(body).expect(401);
    });

    it('401 with wrong HMAC secret (correct bearer format, wrong HMAC signature)', async () => {
      const body = {
        sessionId: 'test-session',
        flowId,
        flowRunId,
        channelKind: ChannelKindENUM.HTTP,
        channelRef: {},
        messages: [{ role: ConversationRoleENUM.USER, text: 'hello' }],
      };
      // Headers signed with the wrong secret → guard rejects the HMAC
      await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(WRONG_TOKEN, 'POST', path, body))
        .send(body)
        .expect(401);
    });
  });

  describe('POST /internal/conversations/window — auth guard', () => {
    it('401 with no Authorization header', async () => {
      const body = { sessionId: 'test-session', flowId, n: 10, order: 'ASC' };
      await request(httpServer(app)).post('/internal/conversations/window').send(body).expect(401);
    });
  });

  // ── Happy-path append ──────────────────────────────────────────────────────

  describe('POST /internal/conversations/append — valid signed request', () => {
    it('returns 201 with conversationId + appendedSeqs; org resolved from FlowRun', async () => {
      const path = '/internal/conversations/append';
      const sessionId = `ctrl-append-${Date.now()}`;
      const body = {
        sessionId,
        flowId,
        flowRunId,
        channelKind: ChannelKindENUM.HTTP,
        channelRef: { source: 'e2e' },
        messages: [
          { role: ConversationRoleENUM.USER, text: 'user says hi' },
          { role: ConversationRoleENUM.ASSISTANT, text: 'assistant replies' },
        ],
      };

      const res = await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, body))
        .send(body)
        .expect(201);

      const responseBody = jsonBody<{ conversationId: string; appendedSeqs: number[] }>(res);
      expect(typeof responseBody.conversationId).toBe('string');
      expect(responseBody.conversationId.length).toBeGreaterThan(0);
      expect(responseBody.appendedSeqs).toHaveLength(2);
      expect(responseBody.appendedSeqs[0]).toBe(1);
      expect(responseBody.appendedSeqs[1]).toBe(2);

      // Verify the conversation row's organizationId was resolved from FlowRun (not body)
      const convoRow = await ds.getRepository(Conversation).findOne({
        where: { conversationId: responseBody.conversationId },
        select: { conversationId: true, organizationId: true },
      });
      expect(convoRow).not.toBeNull();
      expect(convoRow?.organizationId).toBe(orgId);
    });
  });

  // ── Happy-path window ──────────────────────────────────────────────────────

  describe('POST /internal/conversations/window — valid signed request', () => {
    it('returns 201 with the message window after an append', async () => {
      const sessionId = `ctrl-window-${Date.now()}`;

      // First append some messages
      const appendPath = '/internal/conversations/append';
      const appendBody = {
        sessionId,
        flowId,
        flowRunId,
        channelKind: ChannelKindENUM.HTTP,
        channelRef: {},
        messages: [
          { role: ConversationRoleENUM.USER, text: 'window-msg-1' },
          { role: ConversationRoleENUM.USER, text: 'window-msg-2' },
        ],
      };
      await request(httpServer(app))
        .post(appendPath)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', appendPath, appendBody))
        .send(appendBody)
        .expect(201);

      // Now fetch the window
      const windowPath = '/internal/conversations/window';
      const windowBody = { sessionId, flowId, flowRunId, n: 10, order: 'ASC' };
      const res = await request(httpServer(app))
        .post(windowPath)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', windowPath, windowBody))
        .send(windowBody)
        .expect(201);

      const responseBody = jsonBody<{ conversationId: string; messages: { seq: number; text: string }[]; hasMore: boolean }>(res);
      expect(responseBody.messages).toHaveLength(2);
      expect(responseBody.messages[0].seq).toBe(1);
      expect(responseBody.messages[0].text).toBe('window-msg-1');
      expect(responseBody.messages[1].seq).toBe(2);
      expect(responseBody.messages[1].text).toBe('window-msg-2');
      expect(responseBody.hasMore).toBe(false);
    });
  });

  // ── Happy-path summary ─────────────────────────────────────────────────────

  describe('POST /internal/conversations/summary — valid signed request', () => {
    it('returns 201 { ok: true } and persists the summary on the conversation row', async () => {
      const sessionId = `ctrl-summary-${Date.now()}`;

      // Seed a conversation via append
      const appendPath = '/internal/conversations/append';
      const appendBody = {
        sessionId,
        flowId,
        flowRunId,
        channelKind: ChannelKindENUM.HTTP,
        channelRef: {},
        messages: [
          { role: ConversationRoleENUM.USER, text: 'msg-for-summary-1' },
          { role: ConversationRoleENUM.USER, text: 'msg-for-summary-2' },
        ],
      };
      const appendRes = await request(httpServer(app))
        .post(appendPath)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', appendPath, appendBody))
        .send(appendBody)
        .expect(201);

      const appendBody2 = jsonBody<{ conversationId: string }>(appendRes);
      const conversationId = appendBody2.conversationId;

      // Save a summary
      const summaryPath = '/internal/conversations/summary';
      const summaryBody = { conversationId, flowRunId, summary: 'A concise summary', summarizedThroughSeq: 1 };
      const res = await request(httpServer(app))
        .post(summaryPath)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', summaryPath, summaryBody))
        .send(summaryBody)
        .expect(201);

      const responseBody = jsonBody<{ ok: boolean }>(res);
      expect(responseBody.ok).toBe(true);

      // Verify it persisted on the DB row
      const convoRow = await ds.getRepository(Conversation).findOne({
        where: { conversationId },
        select: { conversationId: true, summary: true, summarizedThroughSeq: true },
      });
      expect(convoRow?.summary).toBe('A concise summary');
      expect(convoRow?.summarizedThroughSeq).toBe(1);
    });
  });

  // ── 404 on unknown flowRunId ───────────────────────────────────────────────

  describe('POST /internal/conversations/append — unknown flowRunId', () => {
    it('returns 404 when the flowRunId does not exist', async () => {
      const path = '/internal/conversations/append';
      const body = {
        sessionId: 'unknown-run',
        flowId,
        // Valid UUID v4 format that does not exist in the DB
        flowRunId: '00000000-0000-4000-8000-000000000099',
        channelKind: ChannelKindENUM.HTTP,
        channelRef: {},
        messages: [{ role: ConversationRoleENUM.USER, text: 'should 404' }],
      };
      await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, body))
        .send(body)
        .expect(404);
    });
  });

  // ── 400 on DTO validation failure ─────────────────────────────────────────

  describe('POST /internal/conversations/append — DTO validation', () => {
    it('returns 400 when channelKind is not a valid enum value', async () => {
      const path = '/internal/conversations/append';
      const body = {
        sessionId: 'bad-dto',
        flowId,
        flowRunId,
        channelKind: 'NOT_A_VALID_ENUM',
        channelRef: {},
        messages: [{ role: ConversationRoleENUM.USER, text: 'hi' }],
      };
      await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, body))
        .send(body)
        .expect(400);
    });
  });
});

// ---------------------------------------------------------------------------
// SVC-ARCH-002 / SVC-SEC-003: cross-org run-binding is now MANDATORY. window()
// and summary() always resolve the org from the run row via the required
// body.flowRunId (no X-KF-Run-Id header, no caller-supplied-id fallback), and
// reject when the supplied flowId (window) or the conversation's org (summary)
// does not match the run. These tests cover: mismatch → 403, match → 201,
// missing flowRunId → 400 (DTO), and unknown flowRunId → 404.
// ---------------------------------------------------------------------------
describe('ConversationInternalController — mandatory run-binding (e2e, SVC-ARCH-002/SEC-003)', () => {
  let app: INestApplication;
  let ds: DataSource;

  let orgAId: string;
  let flowAId: string;
  let flowRunAId: string;

  let orgBId: string;
  let flowBId: string;
  let flowRunBId: string;
  let conversationBId: string;

  beforeAll(async () => {
    process.env['SVC_INTERNAL_TOKEN'] = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();

    ds = app.get(DataSource);

    const fixtureA = await seedOrgAndFlow(ds);
    orgAId = fixtureA.org.organizationId;
    flowAId = fixtureA.flow.flowId;

    const fixtureB = await seedOrgAndFlow(ds);
    orgBId = fixtureB.org.organizationId;
    flowBId = fixtureB.flow.flowId;

    const runRepo = ds.getRepository(FlowRun);
    const runA = await runRepo.save(
      runRepo.create({
        organizationId: orgAId,
        flowId: flowAId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: fixtureA.flow as unknown as FlowRun['flowSnapshot'],
      }),
    );
    flowRunAId = runA.flowRunId;

    const runB = await runRepo.save(
      runRepo.create({
        organizationId: orgBId,
        flowId: flowBId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: fixtureB.flow as unknown as FlowRun['flowSnapshot'],
      }),
    );
    flowRunBId = runB.flowRunId;

    // Seed a conversation that belongs to org B via a real append() call.
    const appendPath = '/internal/conversations/append';
    const appendBody = {
      sessionId: 'run-binding-org-b-session',
      flowId: flowBId,
      flowRunId: flowRunBId,
      channelKind: ChannelKindENUM.HTTP,
      channelRef: {},
      messages: [{ role: ConversationRoleENUM.USER, text: 'org b message' }],
    };
    const appendRes = await request(httpServer(app))
      .post(appendPath)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', appendPath, appendBody))
      .send(appendBody)
      .expect(201);
    conversationBId = jsonBody<{ conversationId: string }>(appendRes).conversationId;
  });

  afterAll(async () => {
    await ds
      .getRepository(ConversationMessage)
      .delete({ organizationId: orgBId })
      .catch(() => undefined);
    await ds
      .getRepository(Conversation)
      .delete({ organizationId: orgBId })
      .catch(() => undefined);
    await ds
      .getRepository(FlowRun)
      .delete({ organizationId: orgAId })
      .catch(() => undefined);
    await ds
      .getRepository(FlowRun)
      .delete({ organizationId: orgBId })
      .catch(() => undefined);
    await deleteSeededOrg(ds, orgAId).catch(() => undefined);
    await deleteSeededOrg(ds, orgBId).catch(() => undefined);
    await app?.close();
  });

  describe('POST /internal/conversations/window — run-binding via body.flowRunId', () => {
    it('403 flow_mismatch when the run does not own body.flowId', async () => {
      const path = '/internal/conversations/window';
      // flowRunAId's run owns flowAId, not flowBId supplied in the body.
      const body = { sessionId: 'window-mismatch-session', flowId: flowBId, flowRunId: flowRunAId, n: 10, order: 'ASC' as const };

      await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, body))
        .send(body)
        .expect(403);
    });

    it('succeeds when the run DOES own body.flowId (matching run-binding)', async () => {
      const path = '/internal/conversations/window';
      const body = { sessionId: 'window-match-session', flowId: flowAId, flowRunId: flowRunAId, n: 10, order: 'ASC' as const };

      await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, body))
        .send(body)
        .expect(201);
    });

    it('400 when flowRunId is absent (now a required field)', async () => {
      const path = '/internal/conversations/window';
      const body = { sessionId: 'window-no-run-session', flowId: flowAId, n: 10, order: 'ASC' as const };

      await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, body))
        .send(body)
        .expect(400);
    });

    it('404 when flowRunId does not exist', async () => {
      const path = '/internal/conversations/window';
      const body = { sessionId: 'window-unknown-run-session', flowId: flowAId, flowRunId: '00000000-0000-4000-8000-0000000000aa', n: 10, order: 'ASC' as const };

      await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, body))
        .send(body)
        .expect(404);
    });
  });

  describe('POST /internal/conversations/summary — run-binding via body.flowRunId', () => {
    it('403 org_mismatch when the run belongs to a different org than the conversation', async () => {
      const path = '/internal/conversations/summary';
      // flowRunAId belongs to org A; conversationBId belongs to org B.
      const body = { conversationId: conversationBId, flowRunId: flowRunAId, summary: 'cross-org summary attempt', summarizedThroughSeq: 1 };

      await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, body))
        .send(body)
        .expect(403);
    });

    it('succeeds when the run belongs to the SAME org as the conversation (matching run-binding)', async () => {
      const path = '/internal/conversations/summary';
      const body = { conversationId: conversationBId, flowRunId: flowRunBId, summary: 'same-org summary', summarizedThroughSeq: 1 };

      await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, body))
        .send(body)
        .expect(201);

      const convoRow = await ds.getRepository(Conversation).findOne({
        where: { conversationId: conversationBId },
        select: { conversationId: true, summary: true },
      });
      expect(convoRow?.summary).toBe('same-org summary');
    });

    it('400 when flowRunId is absent (now a required field)', async () => {
      const path = '/internal/conversations/summary';
      const body = { conversationId: conversationBId, summary: 'no-run summary', summarizedThroughSeq: 1 };

      await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, body))
        .send(body)
        .expect(400);
    });
  });
});
