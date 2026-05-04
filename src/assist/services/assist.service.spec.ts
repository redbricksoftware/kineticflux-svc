import { ConflictException } from '@nestjs/common';
import { AssistMessageRoleENUM } from '@kineticflux/shared-dto';
import { AssistService } from './assist.service';

// ─── In-memory fakes ──────────────────────────────────────────────────────────

interface ConvRow {
  id: string;
  organizationId: string;
  flowId: string;
  createdByUserId: string;
  greeted: boolean;
  archived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

interface MsgRow {
  id: string;
  conversationId: string;
  organizationId: string;
  role: AssistMessageRoleENUM | string;
  blocks: unknown[];
  createdAt: Date;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: string | null;
  modelId: string | null;
}

function fakeRepoFactory() {
  const conversations: ConvRow[] = [];
  const messages: MsgRow[] = [];
  let n = 0;

  function matchWhere<T extends Record<string, unknown>>(row: T, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([k, v]) => row[k] === v);
  }

  const conv = {
    findOne: (opts: { where: Record<string, unknown> }) =>
      Promise.resolve(conversations.find((c) => matchWhere(c, opts.where))),
    save: (row: Partial<ConvRow>) => {
      const existing = row.id ? conversations.find((c) => c.id === row.id) : null;
      if (existing) {
        Object.assign(existing, row, { updatedAt: new Date() });
        return Promise.resolve(existing);
      }
      const created: ConvRow = {
        id: row.id ?? `conv-${++n}`,
        organizationId: row.organizationId ?? '',
        flowId: row.flowId ?? '',
        createdByUserId: row.createdByUserId ?? '',
        greeted: row.greeted ?? false,
        archived: row.archived ?? false,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      conversations.push(created);
      return Promise.resolve(created);
    },
    find: (opts: { where: Record<string, unknown>; order?: unknown }) =>
      Promise.resolve(conversations.filter((c) => matchWhere(c, opts.where))),
  };

  const msg = {
    find: (opts: { where: Record<string, unknown>; order?: unknown }) =>
      Promise.resolve(
        messages
          .filter((m) => matchWhere(m, opts.where))
          .sort((a, b) => +a.createdAt - +b.createdAt),
      ),
    save: (row: Partial<MsgRow>) => {
      const id = row.id ?? `msg-${++n}`;
      const created: MsgRow = {
        id,
        conversationId: row.conversationId ?? '',
        organizationId: row.organizationId ?? '',
        role: row.role ?? AssistMessageRoleENUM.USER,
        blocks: row.blocks ?? [],
        createdAt: new Date(),
        inputTokens: row.inputTokens ?? null,
        outputTokens: row.outputTokens ?? null,
        costUsd: row.costUsd ?? null,
        modelId: row.modelId ?? null,
      };
      messages.push(created);
      return Promise.resolve(created);
    },
  };

  return { conv, msg, conversations, messages };
}

// ─── Functional stubs for the deps greet/load/reset actually exercise ─────────

function fakeFlowsService() {
  return {
    getById: (_orgId: string, flowId: string) =>
      Promise.resolve({ id: flowId, data: { vertices: [], edges: [] }, basedOnTemplateId: null }),
    updateData: (_orgId: string, _flowId: string, _data: unknown) => Promise.resolve(),
  };
}

function fakeTemplatesService() {
  return {
    listForOrg: (_orgId: string) => Promise.resolve([]),
    getById: (_orgId: string, _id: string) => Promise.resolve(null),
    applyTo: (_orgId: string, _id: string) =>
      Promise.resolve({ vertices: [], edges: [] }),
  };
}

function fakeFlowTemplateContext() {
  return {
    buildContext: (
      _orgId: string,
      _flowId: string,
      _flows: unknown,
      _templates: unknown,
    ) => Promise.resolve(''),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('AssistService — greet/load/reset', () => {
  let svc: AssistService;
  let repos: ReturnType<typeof fakeRepoFactory>;
  const events: Array<{ name: string; payload: unknown }> = [];
  const eventEmitter = {
    emit: (name: string, payload: unknown) => {
      events.push({ name, payload });
      return true;
    },
  };

  beforeEach(() => {
    repos = fakeRepoFactory();
    events.length = 0;
    svc = new AssistService(
      repos.conv as never, // convRepo (default)
      repos.conv as never, // convRepoRead
      repos.msg as never, // msgRepo (default)
      repos.msg as never, // msgRepoRead
      eventEmitter as never, // KFEventEmitterV2
      {} as never, // CostCalculatorService — unused by greet/load/reset
      {} as never, // CanvasSummaryService — unused
      fakeFlowTemplateContext() as never, // FlowTemplateContextService
      {} as never, // AssistStreamService — unused
      fakeFlowsService() as never, // FlowsService
      fakeTemplatesService() as never, // TemplatesService
      {} as never, // SecretRefsService — unused
      {} as never, // ComponentsService — unused
      {} as never, // ComponentAIMetadataService — unused
    );
  });

  describe('greet', () => {
    it('creates conversation + greeting message on first call', async () => {
      const m = await svc.greet('org-1', 'flow-1', 'user-1');
      expect(m.role).toBe(AssistMessageRoleENUM.ASSISTANT);
      expect(m.blocks[0]).toEqual(expect.objectContaining({ kind: 'text' }));
      expect(events.find((e) => e.name === 'assist.conversation.created')).toBeTruthy();
      expect(events.find((e) => e.name === 'assist.message.created')).toBeTruthy();
    });

    it('throws ConflictException on second call when assistant message already exists', async () => {
      await svc.greet('org-1', 'flow-1', 'user-1');
      await expect(svc.greet('org-1', 'flow-1', 'user-1')).rejects.toThrow(ConflictException);
    });

    it('succeeds again after reset', async () => {
      await svc.greet('org-1', 'flow-1', 'user-1');
      await svc.reset('org-1', 'flow-1', 'user-1');
      await expect(svc.greet('org-1', 'flow-1', 'user-1')).resolves.toBeTruthy();
    });
  });

  describe('loadConversation', () => {
    it('auto-creates if missing', async () => {
      const c = await svc.loadConversation('org-1', 'flow-1', 'user-1');
      expect(c.flowId).toBe('flow-1');
      expect(c.messages).toEqual([]);
    });

    it('returns active (non-archived) conversation only', async () => {
      const a = await svc.loadConversation('org-1', 'flow-1', 'user-1');
      await svc.reset('org-1', 'flow-1', 'user-1');
      const b = await svc.loadConversation('org-1', 'flow-1', 'user-1');
      expect(b.id).not.toBe(a.id);
    });
  });

  describe('reset', () => {
    it('succeeds even when no conversation exists for the flow', async () => {
      const fresh = await svc.reset('org-1', 'flow-nonexistent', 'user-1');
      expect(fresh.flowId).toBe('flow-nonexistent');
      expect(fresh.archived).toBe(false);
    });
  });
});
