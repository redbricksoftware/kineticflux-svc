import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AssistMessageRoleENUM, PermissionENUM, RoleENUM, uuidv7 } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { KEEP_RECENT } from '../src/assist/services/assist-compaction.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, EMPTY_FLOW_GRAPH, type SeededFixture } from './helpers/seedFixtures.js';
import { FakeAnthropic, textDelta, stop } from './helpers/anthropic-mock.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';

/**
 * The FakeAnthropic helper only mocks `messages.stream`. AssistCompactionService
 * calls `client.messages.create` (non-streaming) for the summarizer turn.
 * This extended fake adds that method so both code paths resolve deterministically.
 *
 * `create` captures its call arguments so tests can inspect the summarizer inputs.
 * `stream` captures its call arguments so tests can inspect the kept verbatim window
 * and the system prompt passed to the main-turn model call.
 */
interface CreateArgs {
  model: string;
  system: string;
  messages: Array<{ role: string; content: string }>;
}

interface StreamArgs {
  system: Array<{ type: string; text: string }>;
  messages: Array<{ role: string; content: unknown }>;
}

class FakeAnthropicWithCreate extends FakeAnthropic {
  readonly createCalls: CreateArgs[] = [];
  readonly streamCallArgs: StreamArgs[] = [];

  /** Fixed summary text returned by every create() call. */
  static readonly SUMMARY_TEXT = 'E2E SUMMARY';

  /**
   * Override the parent's `messages` property to add `create` and to capture
   * stream call args. We cannot call `super.messages.stream(...)` directly
   * because instance properties (set in the constructor body) are not on the
   * prototype chain — instead we grab the parent's stream implementation AFTER
   * the parent constructor runs and delegate to it.
   */
  constructor() {
    super();
    const parentStream = this.messages.stream as jest.Mock;

    // Replace messages with a new object that has both stream (capturing args)
    // and create (fixed summarizer response). Arrow functions capture `this`
    // lexically, so no `const self = this` alias is needed.
    this.messages = {
      stream: jest.fn((...args: unknown[]): AsyncIterable<{ type: string; [k: string]: unknown }> => {
        this.streamCallArgs.push(args[0] as StreamArgs);
        // Delegate to the parent's original stream implementation.
        return (parentStream as (...a: unknown[]) => AsyncIterable<{ type: string; [k: string]: unknown }>)(...args);
      }),

      create: jest.fn((...args: unknown[]) => {
        this.createCalls.push(args[0] as CreateArgs);
        return Promise.resolve({
          content: [{ type: 'text', text: FakeAnthropicWithCreate.SUMMARY_TEXT }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 200, output_tokens: 50 },
        });
      }),
    } as FakeAnthropic['messages'] & { create: jest.Mock };
  }

  resetAll(): void {
    super.reset();
    this.createCalls.length = 0;
    this.streamCallArgs.length = 0;
    (this.messages as unknown as { create: jest.Mock }).create.mockClear();
    (this.messages.stream as jest.Mock).mockClear();
  }
}

/**
 * End-to-end test for T3 auto-compaction.
 *
 * Seeds > COMPACT_TRIGGER assist_messages (with a tool-pair near the boundary),
 * drives a real POST /assist/messages turn through the full NestJS pipeline, and
 * asserts that:
 *  (a) The assist_conversations row is updated with the expected summary and a
 *      non-null summarizedThroughMessageId.
 *  (b) The boundary did NOT split the seeded tool-call/tool-result pair —
 *      the message immediately after the pointer is a USER row (kept-window-
 *      starts-at-USER invariant).
 *  (c) The main-turn stream call received the kept verbatim window (≈ KEEP_RECENT
 *      messages, not all 35+) and a system prompt containing the summary.
 *
 * Modelled exactly on assist-flow-level.e2e-spec.ts (same bootstrap, same helpers).
 */
describe('Assist compaction (e2e) — auto-compaction fires on a long conversation', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let anthropic: FakeAnthropicWithCreate;
  let assistService: AssistService;

  const seededOrgs: string[] = [];
  const seededUsers: BootstrappedUser[] = [];

  async function seedScenario(): Promise<{
    orgId: string;
    flowId: string;
    token: string;
    fixture: SeededFixture;
  }> {
    const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
    seededOrgs.push(fixture.org.organizationId);
    const editor = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    seededUsers.push(editor);
    return {
      orgId: fixture.org.organizationId,
      flowId: fixture.flow.flowId,
      token: editor.accessToken,
      fixture,
    };
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn().mockResolvedValue(undefined),
        read: jest.fn().mockResolvedValue('value'),
        delete: jest.fn().mockResolvedValue(undefined),
        kvCurrentVersion: jest.fn().mockResolvedValue(1),
        kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
        writePolicy: jest.fn().mockResolvedValue(undefined),
      })
      .overrideProvider(AssistConfigService)
      .useValue({
        resolveForOrg: jest.fn().mockResolvedValue({
          status: 'OK',
          provider: 'ANTHROPIC',
          modelId: 'claude-opus-5-6',
          apiKey: 'sk-test',
          baseUrl: null,
        }),
      })
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    assistService = module.get(AssistService);
    anthropic = new FakeAnthropicWithCreate();
    assistService.setProviderForTest(new AnthropicProvider(anthropic as never));
  }, 60_000);

  afterAll(async () => {
    for (const orgId of seededOrgs) {
      try {
        await ds.getRepository(AssistMessage).delete({ organizationId: orgId });
        await ds.getRepository(AssistConversation).delete({ organizationId: orgId });
        await deleteSeededOrg(ds, orgId);
      } catch {
        // best-effort
      }
    }
    for (const u of seededUsers) {
      try {
        await deleteBootstrappedUser(ds, u);
      } catch {
        // best-effort
      }
    }
    await app.close();
  });

  beforeEach(() => {
    anthropic.resetAll();
  });

  /**
   * Seed MSG_COUNT assist_messages on an active conversation.
   *
   * Layout (0-indexed, all within the verbatim window since no prior compaction):
   *
   *   rows 0..21   → alternating USER/ASSISTANT (text blocks only)
   *   row  22      → ASSISTANT with a tool-call block (callId = TOOL_CALL_ID)
   *   row  23      → ASSISTANT with a tool-result block (callId = TOOL_CALL_ID)
   *   rows 24..33  → alternating USER/ASSISTANT (text blocks only)
   *
   * Total: 34 rows (> COMPACT_TRIGGER=30).
   *
   * NOTE: AssistService persists the new POST user message into the verbatim
   * window BEFORE maybeCompact runs (assist.service.ts), so the window the
   * boundary sees is 35 rows (the 34 seeded + the new user message at the end),
   * NOT 34. KEEP_RECENT=16 → raw boundary index = 35-16 = 19. Seeded rows
   * alternate even=USER/odd=ASSISTANT in 0..21, so index 19 is ASSISTANT; the
   * boundary snaps FORWARD to the next USER row at index 20. Folded: rows 0..19
   * (20 rows); kept: rows 20..34 (the new user message is the last kept row).
   * The tool-call row (22) and tool-result row (23) are both in the kept window
   * (>= 20), so the pair is NOT split, and the first kept row (20) is USER.
   *
   * The assertions below derive everything from the persisted pointer — they do
   * NOT hardcode these indices — so they stay correct regardless of this arithmetic.
   */
  it('compaction fires, persists summary + pointer, and does not split the tool-call/tool-result pair', async () => {
    const MSG_COUNT = 34; // > COMPACT_TRIGGER (30)

    const { orgId, flowId, token } = await seedScenario();

    // Seed an active conversation directly — sendUserMessage will call
    // getOrCreateActive which uses the writer, so we insert via the writer repo.
    const convRepo = ds.getRepository(AssistConversation);
    const msgRepo = ds.getRepository(AssistMessage);

    const conv = await convRepo.save(
      convRepo.create({
        organizationId: orgId,
        flowId,
        createdByUserId: uuidv7(),
        greeted: false,
        archived: false,
        summary: null,
        summarizedThroughMessageId: null,
        summaryUpdatedAt: null,
      } as Partial<AssistConversation>),
    );

    // Seed MSG_COUNT messages with explicit createdAt to guarantee ordering.
    // uuid-v7 carries ms-precision timestamps; sequential inserts within the
    // same millisecond risk identical sort keys, so we use explicit createdAt.
    const TOOL_CALL_ID = uuidv7();
    const seededIds: string[] = [];
    const baseTime = new Date('2025-01-01T00:00:00.000Z').getTime();

    for (let i = 0; i < MSG_COUNT; i++) {
      const id = uuidv7();
      seededIds.push(id);
      const createdAt = new Date(baseTime + i * 1000);

      let role: AssistMessageRoleENUM;
      let blocks: AssistMessage['blocks'];

      if (i === 22) {
        // ASSISTANT row carrying a tool-call block (near kept-window boundary)
        role = AssistMessageRoleENUM.ASSISTANT;
        blocks = [{ kind: 'tool-call', callId: TOOL_CALL_ID, toolName: 'list_nodes' as never, args: {} }];
      } else if (i === 23) {
        // ASSISTANT row carrying the paired tool-result block
        role = AssistMessageRoleENUM.ASSISTANT;
        blocks = [{ kind: 'tool-result', callId: TOOL_CALL_ID, result: { nodes: [] } }];
      } else {
        // Alternating USER / ASSISTANT
        role = i % 2 === 0 ? AssistMessageRoleENUM.USER : AssistMessageRoleENUM.ASSISTANT;
        blocks = [{ kind: 'text', text: `Message ${i}` }];
      }

      await msgRepo.save({
        id,
        conversationId: conv.id,
        organizationId: orgId,
        role,
        blocks,
        inputTokens: null,
        outputTokens: null,
        cacheCreationTokens: null,
        cacheReadTokens: null,
        costUsd: null,
        modelId: null,
        createdAt,
      } as unknown as AssistMessage);
    }

    // Enqueue the main-turn stream response (simple text, no tool calls).
    anthropic.enqueue([textDelta('Compaction acknowledged'), stop(80, 20)]);

    // Send one user message — this drives the full compaction + main-turn path.
    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'trigger compaction' });

    expect(res.status).toBe(201);
    expect(res.text).toContain('event: done');

    // ─── Assertion (a): summary + pointer persisted ────────────────────────────
    // Re-fetch the conversation via the DataSource (writer) to see the UPDATE
    // that AssistCompactionService applied.
    const updatedConv = await convRepo.findOne({
      where: { id: conv.id, organizationId: orgId },
    });
    expect(updatedConv).not.toBeNull();
    expect(updatedConv!.summary).toBe(FakeAnthropicWithCreate.SUMMARY_TEXT);
    expect(updatedConv!.summarizedThroughMessageId).not.toBeNull();

    // ─── Assertion (b): tool-pair not split ────────────────────────────────────
    // The summarizedThroughMessageId points to the LAST folded row.
    // Verify that the message immediately AFTER that pointer (the first kept row)
    // is a USER row — this proves the boundary snap preserved the USER-starts-
    // kept-window invariant, which in turn guarantees the tool pair (rows 22/23)
    // is not straddled.
    const pointer = updatedConv!.summarizedThroughMessageId!;

    // Fetch all seeded messages in createdAt order to find the pointer position.
    const allMessages = await msgRepo.find({
      where: { conversationId: conv.id, organizationId: orgId },
      order: { createdAt: 'ASC' },
    });

    const pointerIdx = allMessages.findIndex((m) => m.id === pointer);
    expect(pointerIdx).toBeGreaterThanOrEqual(0); // pointer must exist
    expect(pointerIdx).toBeLessThan(allMessages.length - 1); // must not be the last row

    const firstKeptRow = allMessages[pointerIdx + 1];
    expect(firstKeptRow.role).toBe(AssistMessageRoleENUM.USER);

    // Belt-and-suspenders: confirm the tool-call row and tool-result row are
    // on the SAME side of the boundary (both kept, since indices 22/23 > pointerIdx).
    const toolCallRow = allMessages.find((m) => {
      const b = m.blocks.find((b) => b.kind === 'tool-call' && b.callId === TOOL_CALL_ID);
      return b !== undefined;
    });
    const toolResultRow = allMessages.find((m) => {
      const b = m.blocks.find((b) => b.kind === 'tool-result' && b.callId === TOOL_CALL_ID);
      return b !== undefined;
    });

    expect(toolCallRow).toBeDefined();
    expect(toolResultRow).toBeDefined();

    const toolCallIdx = allMessages.findIndex((m) => m.id === toolCallRow!.id);
    const toolResultIdx = allMessages.findIndex((m) => m.id === toolResultRow!.id);

    // Both must be on the SAME side of the pointer (either both folded or both kept).
    const toolCallFolded = toolCallIdx <= pointerIdx;
    const toolResultFolded = toolResultIdx <= pointerIdx;
    expect(toolCallFolded).toBe(toolResultFolded);

    // ─── Assertion (c): kept window + system prompt in stream args ─────────────
    // The main-turn stream() was called at least once.
    expect(anthropic.streamCallArgs.length).toBeGreaterThanOrEqual(1);

    const firstStreamCall = anthropic.streamCallArgs[0];

    // System prompt must contain <conversation_summary> with the E2E SUMMARY text.
    const systemBlocks = firstStreamCall.system as Array<{ type: string; text: string }>;
    const systemText = systemBlocks.map((b) => b.text).join('');
    expect(systemText).toContain('<conversation_summary>');
    expect(systemText).toContain(FakeAnthropicWithCreate.SUMMARY_TEXT);

    // The messages array passed to the main-turn stream must be the kept verbatim
    // window (≈ KEEP_RECENT rows), NOT the full pre-compaction history.
    // The kept window starts with the seeded rows from the boundary onwards, plus
    // the user message injected by sendUserMessage. So the count must be significantly
    // less than the pre-compaction total (34 seeded + 1 new = 35).
    // KEEP_RECENT=16 + 1 new user msg = 17 Anthropic messages at most (toAnthropicMessages
    // may collapse rows, so we check it's <= KEEP_RECENT + 2 and < 34).
    const streamMessageCount = (firstStreamCall.messages as unknown[]).length;
    expect(streamMessageCount).toBeLessThan(MSG_COUNT); // definitely not the full history
    expect(streamMessageCount).toBeLessThanOrEqual(KEEP_RECENT + 2); // kept window + headroom for the new user msg
  });
});
