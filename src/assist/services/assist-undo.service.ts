import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { type EntityManager, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity.js';
import { Flow, type FlowGraph } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { AssistConversation } from '../entities/assist-conversation.entity.js';
import { AssistUndoSnapshot } from '../entities/assist-undo-snapshot.entity.js';
import { ASSIST_EVENTS } from '../events/assist.events.js';
import { AssistTurnLock, TURN_IN_PROGRESS_CODE, TURN_TAKEN_OVER_CODE, type TurnLease } from './assist-turn-lock.service.js';
import { stableGraphHash } from './stable-graph-hash.js';
import type { AssistUndoAvailabilityDTO, AssistUndoResultDTO } from '../dto/assist-undo.dto.js';

// Minimal contract — same string-token FlowsService the AssistService injects.
interface FlowsServiceLike {
  getById: (orgId: string, flowId: string, options?: { fromWriter?: boolean }) => Promise<{ id: string; data: unknown; basedOnTemplateId?: string | null }>;
  updateData: (orgId: string, flowId: string, data: FlowGraph, actorUserId?: string, guard?: (em: EntityManager) => Promise<void>) => Promise<unknown>;
}

const EMPTY_GRAPH = { nodes: [], edges: [] } as unknown as FlowGraph;

/** Before the hash of a snapshot whose turn waits for an answer. It equals no hash, so an earlier svc does not offer it either. */
const PAUSED = 'paused:';

/** A stopped turn that finishes its last action is waited for, one that still answers is not. */
const UNDO_WAIT_MS = 5_000;

@Injectable()
export class AssistUndoService {
  private readonly logger = new Logger(AssistUndoService.name);

  constructor(
    @InjectRepository(AssistUndoSnapshot) private readonly snapRepo: Repository<AssistUndoSnapshot>,
    @InjectRepository(AssistConversation) private readonly convRepo: Repository<AssistConversation>,
    @Inject('FlowsService') private readonly flowsService: FlowsServiceLike,
    private readonly events: KFEventEmitterV2,
    private readonly turnLock: AssistTurnLock,
  ) {}

  /**
   * Capture the pre-turn graph as the single-slot undo snapshot for this
   * conversation — but ONLY when the turn actually changed the graph (pre/post
   * hashes differ). Best-effort: a failure here must never fail the turn.
   *
   * `paused`: the turn waits for an answer. Half a turn is not offered; the turn that goes
   * on with the answer takes the graph from here (`graphBeforePause`).
   */
  async captureIfChanged(orgId: string, flowId: string, conversationId: string, messageId: string, preGraph: FlowGraph, postGraph: FlowGraph, paused = false): Promise<void> {
    try {
      const postGraphHash = stableGraphHash(postGraph);
      if (stableGraphHash(preGraph) === postGraphHash) return; // read-only / all-failed turn
      await this.snapRepo.upsert({ conversationId, organizationId: orgId, flowId, messageId, preGraph, postGraphHash: (paused ? PAUSED : '') + postGraphHash } as unknown as QueryDeepPartialEntity<AssistUndoSnapshot>, ['conversationId']);
    } catch (e) {
      this.logger.warn(`captureIfChanged failed conv=${conversationId}: ${String(e)} — undo unavailable for this turn`);
    }
  }

  /** The graph before a turn that paused for an answer, or null when it changed nothing, or somebody has changed the flow since. */
  async graphBeforePause(orgId: string, conversationId: string, currentGraph: FlowGraph): Promise<FlowGraph | null> {
    try {
      const snap = await this.snapRepo.findOne({ where: { conversationId, organizationId: orgId } });
      return snap?.postGraphHash === PAUSED + stableGraphHash(currentGraph) ? snap.preGraph : null;
    } catch (e) {
      this.logger.warn(`graphBeforePause failed conv=${conversationId}: ${String(e)} — undo covers this turn from its pause`);
      return null;
    }
  }

  /** From the writer, as the rest here: this is asked for as soon as a turn has ended. */
  private async snapshotOf(orgId: string, flowId: string): Promise<AssistUndoSnapshot | null> {
    const conv = await this.convRepo.findOne({ where: { organizationId: orgId, flowId, archived: false } });
    const snap = conv && (await this.snapRepo.findOne({ where: { conversationId: conv.id, organizationId: orgId } }));
    return snap?.postGraphHash.startsWith(PAUSED) ? null : snap;
  }

  async getAvailability(orgId: string, flowId: string): Promise<AssistUndoAvailabilityDTO> {
    const snap = await this.snapshotOf(orgId, flowId);
    if (!snap) return { available: false };
    const currentGraph = ((await this.flowsService.getById(orgId, flowId, { fromWriter: true })).data as FlowGraph | null) ?? EMPTY_GRAPH;
    if (stableGraphHash(currentGraph) !== snap.postGraphHash) return { available: false };
    return { available: true, messageId: snap.messageId, preGraph: snap.preGraph, currentGraph };
  }

  /**
   * Runs as a turn does, one at a time over all servers, and compares the draft inside the
   * transaction of the save, so that it takes back no edit that came after (svc-933-03).
   */
  async undoLastChange(orgId: string, flowId: string, actorUserId: string): Promise<AssistUndoResultDTO> {
    // What the person asked to undo. A turn that ends while this waits leaves a snapshot of its own.
    const snap = await this.snapshotOf(orgId, flowId);
    if (!snap) throw new ConflictException({ code: 'no_undo', message: 'There is nothing to undo.' });
    const conflict = () => new ConflictException({ code: 'undo_conflict', message: 'The flow changed since the last Assist change. Undo is no longer available.' });
    const undo = async (lease: TurnLease): Promise<void> => {
      if ((await this.snapshotOf(orgId, flowId))?.messageId !== snap.messageId) throw conflict();
      const which = { conversationId: snap.conversationId, organizationId: orgId, messageId: snap.messageId };
      let changed = false;
      try {
        await this.flowsService.updateData(orgId, flowId, snap.preGraph, actorUserId, async (em) => {
          await lease.guard(em);
          const flow = await em.findOneOrFail(Flow, { where: { flowId, organizationId: orgId }, relations: { draftVersion: true, publishedVersion: true } });
          changed = stableGraphHash(flow.draftVersion?.data ?? flow.publishedVersion?.data ?? EMPTY_GRAPH) !== snap.postGraphHash;
          if (changed) throw conflict();
        });
      } catch (e) {
        // A manual edit since. Prune the snapshot, so that it is no longer offered.
        if (changed) await this.snapRepo.delete(which);
        throw e;
      }
      await this.snapRepo.delete(which);
    };
    try {
      await this.turnLock.run(orgId, flowId, new AbortController().signal, () => undefined, undo, UNDO_WAIT_MS);
    } catch (e) {
      const { code } = (e instanceof ConflictException ? e.getResponse() : {}) as { code?: string };
      if (code !== TURN_IN_PROGRESS_CODE && code !== TURN_TAKEN_OVER_CODE) throw e;
      throw new ConflictException({ code: TURN_IN_PROGRESS_CODE, message: 'The assistant is still working on this flow. Nothing was undone. Wait until it has finished, then try again.' });
    }
    // FU-9: emit FLOW_REVERTED (not FLOW_MUTATED) so the audit log records a
    // one-click undo distinctly from a forward Assist mutation. The graph did
    // change (to the pre-turn snapshot), but this is a revert, not new authoring.
    this.events.emit(ASSIST_EVENTS.FLOW_REVERTED, {
      conversationId: snap.conversationId,
      flowId,
      organizationId: orgId,
      // LOW-2: attribute the revert to the real actor (not the SYSTEM sentinel).
      actorUserId,
      vertexCount: (snap.preGraph.nodes as unknown[])?.length ?? 0,
      edgeCount: (snap.preGraph.edges as unknown[])?.length ?? 0,
    });
    return { revertedGraph: snap.preGraph };
  }

  /** Best-effort delete of a conversation's snapshot (called on reset). */
  async clearForConversation(orgId: string, conversationId: string): Promise<void> {
    try {
      await this.snapRepo.delete({ conversationId, organizationId: orgId });
    } catch (e) {
      this.logger.warn(`clearForConversation failed conv=${conversationId}: ${String(e)}`);
    }
  }
}
