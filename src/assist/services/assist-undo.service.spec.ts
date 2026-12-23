import { ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { AssistUndoService } from './assist-undo.service.js';
import { ASSIST_EVENTS } from '../events/assist.events.js';
import { stableGraphHash } from './stable-graph-hash.js';
import type { FlowGraph } from '@kineticflux/shared-dto';

const ORG = '00000000-0000-0000-0000-0000000000aa';
const FLOW = '00000000-0000-0000-0000-0000000000bb';
const CONV = '00000000-0000-0000-0000-0000000000cc';
const MSG = '00000000-0000-0000-0000-0000000000dd';
const pre = { nodes: [{ id: 'n1' }], edges: [] } as unknown as FlowGraph;
const post = { nodes: [{ id: 'n1' }, { id: 'n2' }], edges: [] } as unknown as FlowGraph;

function build() {
  const snapRows = new Map<string, Record<string, unknown>>();
  const snapRepo = {
    upsert: jest.fn((row: Record<string, unknown>) => {
      snapRows.set(String(row.conversationId), row);
      return Promise.resolve();
    }),
    findOne: jest.fn(({ where }: { where: { conversationId: string } }) => Promise.resolve(snapRows.get(where.conversationId) ?? null)),
    delete: jest.fn(({ conversationId }: { conversationId: string }) => {
      snapRows.delete(conversationId);
      return Promise.resolve();
    }),
  };
  const convRepo = { findOne: jest.fn(() => Promise.resolve({ id: CONV, organizationId: ORG, flowId: FLOW, archived: false })) };
  let draft: FlowGraph = post;
  const flows = {
    getById: jest.fn(() => Promise.resolve({ id: FLOW, data: draft, basedOnTemplateId: null })),
    updateData: jest.fn(async (_o: string, _f: string, data: FlowGraph, _actor?: string, guard?: (em: EntityManager) => Promise<void>) => {
      await guard?.({ findOneOrFail: () => Promise.resolve({ draftVersion: { data: draft } }) } as unknown as EntityManager);
      draft = data;
    }),
  };
  const events = { emit: jest.fn() };
  // One turn at a time: see assist-disconnect.e2e-spec.ts.
  const lock = { run: (_o: string, _f: string, _left: unknown, _lost: unknown, turn: (lease: unknown) => Promise<void>) => turn({ guard: () => Promise.resolve() }) };
  const svc = new AssistUndoService(snapRepo as never, convRepo as never, flows, events as never, lock as never);
  return {
    svc,
    snapRepo,
    convRepo,
    flows,
    events,
    setDraft: (g: FlowGraph) => {
      draft = g;
    },
    snapRows,
  };
}

describe('AssistUndoService', () => {
  it('captureIfChanged upserts when pre != post', async () => {
    const h = build();
    await h.svc.captureIfChanged(ORG, FLOW, CONV, MSG, pre, post);
    expect(h.snapRepo.upsert).toHaveBeenCalledTimes(1);
    expect(h.snapRows.get(CONV)).toMatchObject({ conversationId: CONV, organizationId: ORG, flowId: FLOW, messageId: MSG, postGraphHash: stableGraphHash(post) });
  });

  it('captureIfChanged is a no-op when the graph is unchanged', async () => {
    const h = build();
    await h.svc.captureIfChanged(ORG, FLOW, CONV, MSG, pre, pre);
    expect(h.snapRepo.upsert).not.toHaveBeenCalled();
  });

  describe('a turn that paused for an answer (svc-011-09)', () => {
    const after = { nodes: [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }], edges: [] } as unknown as FlowGraph;

    it('is not offered while it waits, and is undone as a whole when it has gone on', async () => {
      const h = build();
      await h.svc.captureIfChanged(ORG, FLOW, CONV, MSG, pre, post, true);
      expect(await h.svc.getAvailability(ORG, FLOW)).toEqual({ available: false });
      await expect(h.svc.undoLastChange(ORG, FLOW, 'user-1')).rejects.toMatchObject({ response: { code: 'no_undo' } });

      const start = await h.svc.graphBeforePause(ORG, CONV, post);
      expect(start).toEqual(pre);
      h.setDraft(after);
      await h.svc.captureIfChanged(ORG, FLOW, CONV, 'msg-2', start!, after);
      expect(await h.svc.undoLastChange(ORG, FLOW, 'user-1')).toEqual({ revertedGraph: pre });
    });

    it('starts at the answer when somebody has changed the flow, when nothing paused, and when that cannot be read', async () => {
      const h = build();
      await h.svc.captureIfChanged(ORG, FLOW, CONV, MSG, pre, post, true);
      expect(await h.svc.graphBeforePause(ORG, CONV, after)).toBeNull();
      await h.svc.captureIfChanged(ORG, FLOW, CONV, MSG, pre, post);
      expect(await h.svc.graphBeforePause(ORG, CONV, post)).toBeNull();
      h.snapRepo.findOne.mockRejectedValueOnce(new Error('db down'));
      expect(await h.svc.graphBeforePause(ORG, CONV, post)).toBeNull();
    });
  });

  it('captureIfChanged never throws (best-effort)', async () => {
    const h = build();
    h.snapRepo.upsert.mockRejectedValueOnce(new Error('db down'));
    await expect(h.svc.captureIfChanged(ORG, FLOW, CONV, MSG, pre, post)).resolves.toBeUndefined();
  });

  it('getAvailability returns available with preGraph + currentGraph when draft hash matches', async () => {
    const h = build();
    await h.svc.captureIfChanged(ORG, FLOW, CONV, MSG, pre, post); // draft == post
    const a = await h.svc.getAvailability(ORG, FLOW);
    expect(a).toEqual({ available: true, messageId: MSG, preGraph: pre, currentGraph: post });
  });

  it('getAvailability returns { available:false } after a hand-edit (hash mismatch)', async () => {
    const h = build();
    await h.svc.captureIfChanged(ORG, FLOW, CONV, MSG, pre, post);
    h.setDraft({ nodes: [{ id: 'n1' }, { id: 'n2' }, { id: 'n3-manual' }], edges: [] } as unknown as FlowGraph);
    expect(await h.svc.getAvailability(ORG, FLOW)).toEqual({ available: false });
  });

  it('undoLastChange writes preGraph, deletes the snapshot, emits FLOW_REVERTED (FU-9)', async () => {
    const h = build();
    await h.svc.captureIfChanged(ORG, FLOW, CONV, MSG, pre, post);
    const r = await h.svc.undoLastChange(ORG, FLOW, 'user-1');
    expect(r).toEqual({ revertedGraph: pre });
    expect(h.flows.updateData).toHaveBeenCalledWith(ORG, FLOW, pre, 'user-1', expect.any(Function));
    expect(h.snapRows.get(CONV)).toBeUndefined();
    // FU-9: a one-click undo emits the distinct FLOW_REVERTED event (not FLOW_MUTATED)
    // so the audit log can tell a revert apart from a forward Assist mutation.
    expect(h.events.emit).toHaveBeenCalledWith(ASSIST_EVENTS.FLOW_REVERTED, expect.objectContaining({ flowId: FLOW, organizationId: ORG, conversationId: CONV, actorUserId: 'user-1' }));
    expect(h.events.emit).not.toHaveBeenCalledWith(ASSIST_EVENTS.FLOW_MUTATED, expect.anything());
  });

  it('undoLastChange 409s + deletes the snapshot when the draft changed since', async () => {
    const h = build();
    await h.svc.captureIfChanged(ORG, FLOW, CONV, MSG, pre, post);
    h.setDraft({ nodes: [{ id: 'n1' }, { id: 'n2' }, { id: 'manual' }], edges: [] } as unknown as FlowGraph);
    await expect(h.svc.undoLastChange(ORG, FLOW, 'user-1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.snapRows.get(CONV)).toBeUndefined(); // invalid snapshot pruned
    expect((await h.flows.getById()).data).toMatchObject({ nodes: [{ id: 'n1' }, { id: 'n2' }, { id: 'manual' }] });
  });

  it('undoLastChange 409s when there is no snapshot', async () => {
    const h = build();
    await expect(h.svc.undoLastChange(ORG, FLOW, 'user-1')).rejects.toBeInstanceOf(ConflictException);
  });
});
