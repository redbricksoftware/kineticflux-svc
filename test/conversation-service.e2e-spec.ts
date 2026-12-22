/**
 * ConversationService real-DB e2e suite
 *
 * Exercises the service layer directly (gets ConversationService + DataSource
 * from the booted NestJS app) against a live Postgres test DB.
 *
 * Coverage:
 *   - Monotonic seq under concurrent appends (pessimistic-write lock proof)
 *   - Multi-message append gets consecutive seqs
 *   - Window + summary watermark filtering + hasMore
 *   - Org isolation: same sessionId in org B returns 0 messages
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FlowRun, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { Conversation } from '@kineticflux/shared-dto/conversations/conversation.entity';
import { ConversationMessage } from '@kineticflux/shared-dto/conversations/conversationMessage.entity';
import { ChannelKindENUM, ConversationRoleENUM } from '@kineticflux/shared-dto/enums/conversation.enum';
import { DataSource } from 'typeorm';
import express from 'express';
import { AppModule } from '../src/app.module.js';
import { ConversationService } from '../src/conversations/services/conversation.service.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import type { AppendInput } from '../src/conversations/services/conversation.service.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Delete all conversations (+ cascade messages) scoped to an org before other teardown. */
async function deleteOrgConversations(ds: DataSource, organizationId: string): Promise<void> {
  await ds.getRepository(ConversationMessage).delete({ organizationId });
  await ds.getRepository(Conversation).delete({ organizationId });
}

/** Build a minimal AppendInput with sensible defaults. */
function makeAppendInput(orgId: string, flowId: string, flowRunId: string, sessionId: string, overrides: Partial<AppendInput> = {}): AppendInput {
  return {
    organizationId: orgId,
    sessionId,
    flowId,
    flowRunId,
    channelKind: ChannelKindENUM.HTTP,
    channelRef: { test: true },
    messages: [{ role: ConversationRoleENUM.USER, text: 'hello' }],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('ConversationService (real-DB e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let service: ConversationService;

  // Seeded per describe-level beforeAll
  let orgId: string;
  let flowId: string;
  let flowRunId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();

    ds = app.get(DataSource);
    service = app.get(ConversationService);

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

  // ── Test 1: multi-message append gets consecutive seqs ─────────────────────

  describe('ConversationService.append — multi-message', () => {
    it('appends [USER, ASSISTANT] as consecutive seqs starting from 1', async () => {
      const sessionId = `multi-msg-${Date.now()}`;
      const result = await service.append({
        organizationId: orgId,
        sessionId,
        flowId,
        flowRunId,
        channelKind: ChannelKindENUM.HTTP,
        channelRef: {},
        messages: [
          { role: ConversationRoleENUM.USER, text: 'first' },
          { role: ConversationRoleENUM.ASSISTANT, text: 'second' },
        ],
      });

      expect(result.appendedSeqs).toHaveLength(2);
      expect(result.appendedSeqs[0]).toBe(1);
      expect(result.appendedSeqs[1]).toBe(2);
      expect(typeof result.conversationId).toBe('string');
      expect(result.conversationId.length).toBeGreaterThan(0);
    });
  });

  // ── Test 2: monotonic seq under concurrent appends ─────────────────────────

  describe('ConversationService.append — concurrent seq monotonicity', () => {
    it('fires 3 concurrent appends to the same session; seqs are unique and strictly increasing', async () => {
      const sessionId = `concurrent-${Date.now()}`;

      // Fire 3 concurrent single-message appends to the same (org, flow, sessionId).
      const [r1, r2, r3] = await Promise.all([
        service.append(makeAppendInput(orgId, flowId, flowRunId, sessionId, { messages: [{ role: ConversationRoleENUM.USER, text: 'msg-a' }] })),
        service.append(makeAppendInput(orgId, flowId, flowRunId, sessionId, { messages: [{ role: ConversationRoleENUM.USER, text: 'msg-b' }] })),
        service.append(makeAppendInput(orgId, flowId, flowRunId, sessionId, { messages: [{ role: ConversationRoleENUM.USER, text: 'msg-c' }] })),
      ]);

      const allSeqs = [...r1.appendedSeqs, ...r2.appendedSeqs, ...r3.appendedSeqs].sort((a, b) => a - b);

      // All three conversations must have the same conversationId
      expect(r1.conversationId).toBe(r2.conversationId);
      expect(r2.conversationId).toBe(r3.conversationId);

      // Seqs must be unique — no duplicates (the pessimistic lock serialises writes)
      const uniqueSeqs = new Set(allSeqs);
      expect(uniqueSeqs.size).toBe(3);

      // Seqs must be consecutive integers starting from 1
      expect(allSeqs[0]).toBe(1);
      expect(allSeqs[1]).toBe(2);
      expect(allSeqs[2]).toBe(3);
    });
  });

  // ── Test 3: window + summary watermark + hasMore ───────────────────────────

  describe('ConversationService.loadWindow + saveSummary', () => {
    it('returns messages above summarizedThroughSeq, correct summary, and hasMore flag', async () => {
      const sessionId = `window-summary-${Date.now()}`;
      const N = 6; // append 6 messages

      // Append 6 messages sequentially so we can predict seqs 1-6
      for (let i = 0; i < N; i++) {
        await service.append(
          makeAppendInput(orgId, flowId, flowRunId, sessionId, {
            messages: [{ role: ConversationRoleENUM.USER, text: `msg-${i + 1}` }],
          }),
        );
      }

      // Verify we have 6 before any summary
      const beforeSummary = await service.loadWindow({
        organizationId: orgId,
        sessionId,
        flowId,
        n: 10,
        order: 'ASC',
      });
      expect(beforeSummary.messages).toHaveLength(N);
      expect(beforeSummary.hasMore).toBe(false);
      expect(beforeSummary.summarizedThroughSeq).toBe(0);

      // Save a summary covering the first 3 messages
      const watermark = 3;
      await service.saveSummary({
        organizationId: orgId,
        conversationId: beforeSummary.conversationId,
        summary: 'Summary of first 3',
        summarizedThroughSeq: watermark,
      });

      // loadWindow(n=4) after the watermark: fetches n+1=5 raw rows (DESC), gets
      // seqs [6,5,4,3,2]. hasMore = (5 > 4) = true (raw-row count, before
      // watermark filtering). After filtering seq > 3: visible messages = [6,5,4].
      const afterSummary = await service.loadWindow({
        organizationId: orgId,
        sessionId,
        flowId,
        n: 4,
        order: 'ASC',
      });

      // Summary and watermark persisted correctly
      expect(afterSummary.summary).toBe('Summary of first 3');
      expect(afterSummary.summarizedThroughSeq).toBe(watermark);
      // Only messages with seq > summarizedThroughSeq (3) are returned: seqs 4, 5, 6
      expect(afterSummary.messages).toHaveLength(3);
      expect(afterSummary.messages[0].seq).toBe(4);
      expect(afterSummary.messages[1].seq).toBe(5);
      expect(afterSummary.messages[2].seq).toBe(6);
      // Returned in ASC order (strictly increasing)
      for (let i = 1; i < afterSummary.messages.length; i++) {
        expect(afterSummary.messages[i].seq).toBeGreaterThan(afterSummary.messages[i - 1].seq);
      }
      // hasMore is true: the service fetched n+1=5 raw rows, which exceeds n=4,
      // indicating there are more rows in the DB beyond the window slice (before
      // watermark filtering). The caller uses this as a conservative "might have
      // more" hint — it is correct behavior.
      expect(afterSummary.hasMore).toBe(true);
    });

    it('hasMore is true when there are rows beyond the window size', async () => {
      const sessionId = `has-more-${Date.now()}`;

      // Append 5 messages
      for (let i = 0; i < 5; i++) {
        await service.append(
          makeAppendInput(orgId, flowId, flowRunId, sessionId, {
            messages: [{ role: ConversationRoleENUM.USER, text: `msg-${i}` }],
          }),
        );
      }

      // Request only 3 — should see hasMore=true
      const result = await service.loadWindow({
        organizationId: orgId,
        sessionId,
        flowId,
        n: 3,
        order: 'ASC',
      });

      expect(result.hasMore).toBe(true);
      expect(result.messages).toHaveLength(3);
    });
  });

  // ── Test 3b: reading forward (runner-020-01) ───────────────────────────────

  describe('ConversationService.loadWindow — afterSeq', () => {
    const load = (sessionId: string, afterSeq: number, n: number, order: 'ASC' | 'DESC' = 'ASC') => service.loadWindow({ organizationId: orgId, sessionId, flowId, n, order, afterSeq });

    async function conversationOf(count: number, watermark: number): Promise<string> {
      const sessionId = `forward-${count}-${Date.now()}`;
      let conversationId = '';
      for (let i = 0; i < count; i += 1) {
        ({ conversationId } = await service.append(makeAppendInput(orgId, flowId, flowRunId, sessionId, { messages: [{ role: ConversationRoleENUM.USER, text: `msg-${i + 1}` }] })));
      }
      await service.saveSummary({ organizationId: orgId, conversationId, summary: 'so far', summarizedThroughSeq: watermark });
      return sessionId;
    }

    it('returns the oldest n later messages, ascending, whatever order says and also below the watermark', async () => {
      const sessionId = await conversationOf(7, 3);
      for (const order of ['ASC', 'DESC'] as const) {
        const win = await load(sessionId, 1, 3, order);
        expect(win.messages.map((m) => m.seq)).toEqual([2, 3, 4]);
        expect(win).toMatchObject({ hasMore: true, afterSeq: 1, summary: 'so far', summarizedThroughSeq: 3 });
      }
    });

    it('hasMore is false exactly at the end', async () => {
      const sessionId = await conversationOf(4, 0);
      expect(await load(sessionId, 1, 3)).toMatchObject({ hasMore: false, messages: [{ seq: 2 }, { seq: 3 }, { seq: 4 }] });
      expect(await load(sessionId, 4, 3)).toMatchObject({ hasMore: false, messages: [], afterSeq: 4 });
    });

    it('walks through the whole conversation without a gap', async () => {
      const sessionId = await conversationOf(7, 0);
      const seen: number[] = [];
      for (let after = 0, more = true; more; after = seen.at(-1) ?? after) {
        const win = await load(sessionId, after, 2);
        seen.push(...win.messages.map((m) => m.seq));
        more = win.hasMore;
      }
      expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });

    it('answers for an unknown conversation, too', async () => {
      expect(await load('never-seen', 0, 5)).toEqual({ conversationId: '', summary: null, summarizedThroughSeq: 0, messages: [], hasMore: false, afterSeq: 0 });
    });
  });

  // ── Test 4: org isolation ──────────────────────────────────────────────────

  describe('ConversationService — org isolation', () => {
    it('org B with same sessionId and flowId returns 0 messages', async () => {
      const sessionId = 'dup-session-isolation';

      // Seed a separate org B
      const { org: orgB, flow: flowB } = await seedOrgAndFlow(ds);
      const runRepo = ds.getRepository(FlowRun);
      const runB = await runRepo.save(
        runRepo.create({
          organizationId: orgB.organizationId,
          flowId: flowB.flowId,
          status: RunStatusENUM.RUNNING,
          triggeredBy: RunTriggerENUM.API,
          priorityTier: RunPriorityTierENUM.DEFAULT,
          attempt: 1,
          maxRetries: 3,
          autoRetry: false,
          inputs: {},
          flowSnapshot: flowB as unknown as FlowRun['flowSnapshot'],
        }),
      );

      try {
        // Append under org A's flow
        await service.append(
          makeAppendInput(orgId, flowId, flowRunId, sessionId, {
            messages: [{ role: ConversationRoleENUM.USER, text: 'org-a-message' }],
          }),
        );

        // loadWindow scoped to org B with same sessionId + org B's flowId → 0 messages
        const resultB = await service.loadWindow({
          organizationId: orgB.organizationId,
          sessionId,
          flowId: flowB.flowId,
          n: 10,
          order: 'ASC',
        });
        expect(resultB.messages).toHaveLength(0);
        expect(resultB.conversationId).toBe('');

        // Confirm org A still sees its message
        const resultA = await service.loadWindow({
          organizationId: orgId,
          sessionId,
          flowId,
          n: 10,
          order: 'ASC',
        });
        expect(resultA.messages).toHaveLength(1);
        expect(resultA.messages[0].text).toBe('org-a-message');
      } finally {
        await deleteOrgConversations(ds, orgB.organizationId).catch(() => {
          /* best-effort */
        });
        await deleteSeededOrg(ds, orgB.organizationId).catch(() => {
          /* best-effort */
        });
        await runRepo.delete({ flowRunId: runB.flowRunId }).catch(() => {
          /* best-effort */
        });
      }
    });
  });
});
