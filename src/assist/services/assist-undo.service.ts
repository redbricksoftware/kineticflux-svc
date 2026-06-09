import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity.js';
import type { FlowGraph } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { AssistConversation } from '../entities/assist-conversation.entity.js';
import { AssistUndoSnapshot } from '../entities/assist-undo-snapshot.entity.js';
import { ASSIST_EVENTS } from '../events/assist.events.js';
import { stableGraphHash } from './stable-graph-hash.js';
import type { AssistUndoAvailabilityDTO, AssistUndoResultDTO } from '../dto/assist-undo.dto.js';

// Minimal contract — same string-token FlowsService the AssistService injects.
interface FlowsServiceLike {
  getById: (orgId: string, flowId: string) => Promise<{ id: string; data: unknown; basedOnTemplateId?: string | null }>;
  updateData: (orgId: string, flowId: string, data: FlowGraph, actorUserId?: string) => Promise<void>;
}

const EMPTY_GRAPH = { nodes: [], edges: [] } as unknown as FlowGraph;

@Injectable()
export class AssistUndoService {
  private readonly logger = new Logger(AssistUndoService.name);

  constructor(
    @InjectRepository(AssistUndoSnapshot) private readonly snapRepo: Repository<AssistUndoSnapshot>,
    @InjectRepository(AssistConversation, 'read') private readonly convRepoRead: Repository<AssistConversation>,
    @Inject('FlowsService') private readonly flowsService: FlowsServiceLike,
    private readonly events: KFEventEmitterV2,
  ) {}

  /**
   * Capture the pre-turn graph as the single-slot undo snapshot for this
   * conversation — but ONLY when the turn actually changed the graph (pre/post
   * hashes differ). Best-effort: a failure here must never fail the turn.
   */
  async captureIfChanged(orgId: string, flowId: string, conversationId: string, messageId: string, preGraph: FlowGraph, postGraph: FlowGraph): Promise<void> {
    try {
      const postGraphHash = stableGraphHash(postGraph);
      if (stableGraphHash(preGraph) === postGraphHash) return; // read-only / all-failed turn
      await this.snapRepo.upsert(
        { conversationId, organizationId: orgId, flowId, messageId, preGraph, postGraphHash } as unknown as QueryDeepPartialEntity<AssistUndoSnapshot>,
        ['conversationId'],
      );
    } catch (e) {
      this.logger.warn(`captureIfChanged failed conv=${conversationId}: ${String(e)} — undo unavailable for this turn`);
    }
  }

  async getAvailability(orgId: string, flowId: string): Promise<AssistUndoAvailabilityDTO> {
    const conv = await this.convRepoRead.findOne({ where: { organizationId: orgId, flowId, archived: false } });
    if (!conv) return { available: false };
    const snap = await this.snapRepo.findOne({ where: { conversationId: conv.id, organizationId: orgId } });
    if (!snap) return { available: false };
    const currentGraph = ((await this.flowsService.getById(orgId, flowId)).data as FlowGraph | null) ?? EMPTY_GRAPH;
    if (stableGraphHash(currentGraph) !== snap.postGraphHash) return { available: false };
    return { available: true, messageId: snap.messageId, preGraph: snap.preGraph, currentGraph };
  }

  // Known, accepted TOCTOU: the hash re-check below and the subsequent updateData
  // are not transactional. A concurrent turn/edit landing in that sub-ms window
  // could let undo write preGraph over newer state. The single-slot-per-conversation
  // model + 409-on-mismatch keep the blast radius to a confusing UX state (never
  // data loss or cross-org access), so a row lock is disproportionate pre-launch.
  // Revisit if concurrent editing of one flow becomes real.
  async undoLastChange(orgId: string, flowId: string, actorUserId: string): Promise<AssistUndoResultDTO> {
    const conv = await this.convRepoRead.findOne({ where: { organizationId: orgId, flowId, archived: false } });
    const snap = conv ? await this.snapRepo.findOne({ where: { conversationId: conv.id, organizationId: orgId } }) : null;
    if (!conv || !snap) {
      throw new ConflictException({ code: 'no_undo', message: 'There is nothing to undo.' });
    }
    const currentGraph = ((await this.flowsService.getById(orgId, flowId)).data as FlowGraph | null) ?? EMPTY_GRAPH;
    if (stableGraphHash(currentGraph) !== snap.postGraphHash) {
      // The flow changed since this snapshot was taken (manual edit / another turn).
      // Prune the now-invalid snapshot so it stops being offered, then refuse.
      await this.snapRepo.delete({ conversationId: snap.conversationId, organizationId: orgId });
      throw new ConflictException({ code: 'undo_conflict', message: 'The flow changed since the last Assist change. Undo is no longer available.' });
    }
    await this.flowsService.updateData(orgId, flowId, snap.preGraph, actorUserId);
    await this.snapRepo.delete({ conversationId: snap.conversationId, organizationId: orgId });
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
