import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, type EntityManager, Repository } from 'typeorm';
import { ConnectorInstance, EdgeKindENUM, Flow, FlowDependencyEdge, NodeTypeENUM, SecretRef } from '@kineticflux/shared-dto';
import { EDGE_EXTRACTOR, type EdgeExtractor, type ExtractedEdge } from '../extractors/extractor.contract.js';
import type { GraphEdge, GraphNode } from './atlas.types.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

// ASMISC-4: per-flow extract concurrency inside reconcileOrg. Each extract holds
// a per-flow advisory lock for its own transaction, so distinct flows don't
// contend; keep this modest to bound DB-connection-pool pressure under the
// nightly job. Env-overridable for ops tuning.
//
// Number(env)-fail-open sweep: the old `Number(env ?? '10') || 10` guarded
// against NaN (falsy) but NOT a negative value (`-1 || 10` stays `-1`, a
// truthy number) — a negative concurrency would reach the p-limit/semaphore
// call. requirePosIntEnv closes that gap too (min=1 by default).
const RECONCILE_CONCURRENCY = requirePosIntEnv('DEPGRAPH_RECONCILE_CONCURRENCY', process.env['DEPGRAPH_RECONCILE_CONCURRENCY'], 10);

@Injectable()
export class DependencyGraphService {
  private readonly logger = new Logger(DependencyGraphService.name);

  constructor(
    @InjectRepository(FlowDependencyEdge) private readonly edgeWrite: Repository<FlowDependencyEdge>,
    @InjectRepository(FlowDependencyEdge, 'read') private readonly edgeRead: Repository<FlowDependencyEdge>,
    @InjectRepository(Flow, 'read') private readonly flowRead: Repository<Flow>,
    @InjectRepository(ConnectorInstance, 'read') private readonly ciRead: Repository<ConnectorInstance>,
    @InjectRepository(SecretRef, 'read') private readonly srRead: Repository<SecretRef>,
    @InjectDataSource() private readonly dataSource: DataSource,
    @Inject(EDGE_EXTRACTOR) private readonly extractors: EdgeExtractor[],
    private readonly events: KFEventEmitterV2,
  ) {}

  async extractEdgesForFlow(flowId: string, organizationId: string): Promise<{ edgesAdded: number; edgesRemoved: number }> {
    const deltas = await this.dataSource.transaction(async (em: EntityManager) => {
      // One extraction of a flow at a time, and only then what it is extracted from, all in
      // this transaction on the primary: read before the lock or from the replica, an older
      // version could overwrite the edges of the newer one. (svc-049-03)
      await em.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [flowId]);
      const flow = await em.findOne(Flow, { where: { flowId, organizationId }, relations: { publishedVersion: true } });
      // Published-only: drafts are scratch space. An unpublished flow has no edges, and
      // those of one that was published before, or is deleted, are cleared.
      const version = flow?.publishedVersion as { flowVersionId: string } | null | undefined;
      if (!version) {
        // Count cleared edges so the reconciler can attribute the removal (ASMISC-4).
        const removed = await em.delete(FlowDependencyEdge, { sourceId: flowId, organizationId });
        return { edgesAdded: 0, edgesRemoved: removed.affected ?? 0, hasVersion: false };
      }
      const flowVersionId = version.flowVersionId;

      const producedRaw: ExtractedEdge[] = [];
      for (const ex of this.extractors) {
        producedRaw.push(...(await ex.extract({ id: flowId, organizationId, currentVersion: version as never }, { secretRefRepo: em.getRepository(SecretRef) })));
      }

      // BUG-290: de-dupe by edge identity (targetId|edgeKind|vertexId) BEFORE
      // insert. The partial-unique indexes cover exactly those columns (NOT
      // sourceLocation.inputName), so any extractor emitting two edges to the same
      // target from one vertex (e.g. a secret referenced in two fields, or a
      // connector id under two known keys) would 23505. Keep the first occurrence.
      const seenIdentity = new Set<string>();
      const produced = producedRaw.filter((e) => {
        const k = `${e.targetId}|${e.edgeKind}|${e.sourceLocation.vertexId ?? ''}`;
        if (seenIdentity.has(k)) return false;
        seenIdentity.add(k);
        return true;
      });

      const edgeKey = (e: { targetId: string; edgeKind: EdgeKindENUM; sourceVertexId: string | null | undefined }) => `${e.targetId}|${e.edgeKind}|${e.sourceVertexId ?? ''}`;
      const before = await em.find(FlowDependencyEdge, { where: { sourceId: flowId, organizationId } });
      const beforeKeys = new Set(before.map((e) => edgeKey(e)));
      await em.delete(FlowDependencyEdge, { sourceId: flowId, organizationId });
      if (produced.length > 0) {
        const rows = produced.map((e) => ({
          organizationId,
          sourceType: NodeTypeENUM.FLOW,
          sourceId: flowId,
          sourceFlowVersionId: flowVersionId,
          targetType: e.targetType,
          targetId: e.targetId,
          edgeKind: e.edgeKind,
          sourceVertexId: e.sourceLocation.vertexId,
          sourceLocation: e.sourceLocation,
        }));
        await em.insert(FlowDependencyEdge, rows);
        const afterKeys = new Set(rows.map((r) => edgeKey({ targetId: r.targetId, edgeKind: r.edgeKind, sourceVertexId: r.sourceVertexId })));
        return { edgesAdded: [...afterKeys].filter((k) => !beforeKeys.has(k)).length, edgesRemoved: [...beforeKeys].filter((k) => !afterKeys.has(k)).length, hasVersion: true };
      }
      return { edgesAdded: 0, edgesRemoved: beforeKeys.size, hasVersion: true };
    });
    const { edgesAdded, edgesRemoved } = deltas;
    if (!deltas.hasVersion) return { edgesAdded, edgesRemoved };
    this.events.emit('dependency_graph.recomputed', { flowId, organizationId, edgesAdded, edgesRemoved });
    return { edgesAdded, edgesRemoved };
  }

  async findInboundEdges(params: { organizationId: string; targetType: NodeTypeENUM; targetId: string }): Promise<FlowDependencyEdge[]> {
    return this.edgeRead.find({ where: { organizationId: params.organizationId, targetType: params.targetType, targetId: params.targetId } });
  }

  async findOutboundEdges(params: { organizationId: string; sourceType: NodeTypeENUM; sourceId: string }): Promise<FlowDependencyEdge[]> {
    return this.edgeRead.find({ where: { organizationId: params.organizationId, sourceType: params.sourceType, sourceId: params.sourceId } });
  }

  async findInboundEdgesFresh(params: { organizationId: string; targetType: NodeTypeENUM; targetId: string; refreshIfOlderThanMs: number }): Promise<FlowDependencyEdge[]> {
    // From the primary, where the extraction has just written: its callers refuse a deletion by it.
    const inbound = (): Promise<FlowDependencyEdge[]> => this.edgeWrite.find({ where: { organizationId: params.organizationId, targetType: params.targetType, targetId: params.targetId } });
    const first = await inbound();
    const cutoff = Date.now() - params.refreshIfOlderThanMs;
    const stale = first.filter((e) => new Date(e.computedAt).getTime() < cutoff && e.sourceType === NodeTypeENUM.FLOW);
    const staleFlowIds = Array.from(new Set(stale.map((e) => e.sourceId)));
    for (const fid of staleFlowIds) {
      await this.extractEdgesForFlow(fid, params.organizationId);
    }
    if (staleFlowIds.length === 0) return first;
    return inbound();
  }

  async resolveNodeNames(organizationId: string, refs: Array<{ type: NodeTypeENUM; id: string }>): Promise<Map<string, string | null>> {
    if (refs.length === 0) return new Map();
    const out = new Map<string, string | null>();
    const flowIds = refs.filter((r) => r.type === NodeTypeENUM.FLOW).map((r) => r.id);
    const ciIds = refs.filter((r) => r.type === NodeTypeENUM.CONNECTOR_INSTANCE).map((r) => r.id);
    const srIds = refs.filter((r) => r.type === NodeTypeENUM.SECRET_REF).map((r) => r.id);

    if (flowIds.length > 0) {
      const flows = await this.flowRead.find({
        where: { organizationId, flowId: In(flowIds) },
        select: { flowId: true, name: true },
      });
      for (const f of flows) out.set(f.flowId, f.name ?? null);
    }
    if (ciIds.length > 0) {
      const cis = await this.ciRead.find({
        where: { organizationId, connectorInstanceId: In(ciIds) },
        select: { connectorInstanceId: true, name: true },
      });
      for (const c of cis) out.set(c.connectorInstanceId, c.name ?? null);
    }
    if (srIds.length > 0) {
      const srs = await this.srRead.find({
        where: { organizationId, secretRefId: In(srIds) },
        select: { secretRefId: true, name: true },
      });
      for (const s of srs) out.set(s.secretRefId, s.name ?? null);
    }
    // Any id not present (deleted entity but edge still exists) gets explicit null
    for (const r of refs) if (!out.has(r.id)) out.set(r.id, null);
    return out;
  }

  async buildOrgAtlas(params: { organizationId: string; nodeTypeFilter?: NodeTypeENUM[]; cursor?: string; limit: number }): Promise<{ nodes: GraphNode[]; edges: GraphEdge[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(params.limit, 1), 500);
    const qb = this.edgeRead
      .createQueryBuilder('e')
      .select('e.sourceId', 'sourceId')
      .distinct(true)
      .where('e.organizationId = :orgId', { orgId: params.organizationId })
      .orderBy('e.sourceId', 'ASC')
      .limit(limit + 1);
    if (params.cursor) qb.andWhere('e.sourceId > :cursor', { cursor: params.cursor });
    // ASMISC-12: push nodeTypeFilter into the distinct-sourceId query so only
    // matching source rows are paged. Without this the filter ran in memory
    // AFTER the fetch — a filter that matched zero of a page's sources still
    // returned a non-null nextCursor, producing 0-node phantom pages and forcing
    // clients to over-fetch through the whole graph to find matching nodes.
    if (params.nodeTypeFilter && params.nodeTypeFilter.length > 0) {
      qb.andWhere('e.sourceType IN (:...nodeTypes)', { nodeTypes: params.nodeTypeFilter });
    }
    const rows = await qb.getRawMany<{ sourceId: string }>();
    const hasMore = rows.length > limit;
    const pageSourceIds = rows.slice(0, limit).map((r) => r.sourceId);
    if (pageSourceIds.length === 0) return { nodes: [], edges: [], nextCursor: null };

    const edgeRows = await this.edgeRead.find({
      where: { organizationId: params.organizationId, sourceId: In(pageSourceIds) },
    });

    const nodeMap = new Map<string, GraphNode>();
    const graphEdges: GraphEdge[] = [];
    for (const e of edgeRows) {
      nodeMap.set(e.sourceId, { id: e.sourceId, type: e.sourceType, name: null });
      nodeMap.set(e.targetId, { id: e.targetId, type: e.targetType, name: null });
      graphEdges.push({ id: e.flowDependencyEdgeId, source: e.sourceId, target: e.targetId, kind: e.edgeKind });
    }

    const refs: Array<{ type: NodeTypeENUM; id: string }> = [];
    for (const n of nodeMap.values()) refs.push({ type: n.type, id: n.id });
    const names = await this.resolveNodeNames(params.organizationId, refs);
    for (const [id, n] of nodeMap) nodeMap.set(id, { ...n, name: names.get(id) ?? null });

    // ASMISC-12: the source-type filter is now applied in SQL above, so the
    // paged sources already match the filter. The previous in-memory pass also
    // deleted *target* nodes of other types, which orphaned their edges; we drop
    // it so the returned subgraph (matching sources + the targets they point at)
    // stays edge-consistent.
    return {
      nodes: Array.from(nodeMap.values()),
      edges: graphEdges,
      nextCursor: hasMore ? pageSourceIds[pageSourceIds.length - 1] : null,
    };
  }

  async reconcileOrg(organizationId: string): Promise<{ flowsScanned: number; edgesAdded: number; edgesRemoved: number; driftDetected: boolean }> {
    // Only flow.flowId is read here; extractEdgesForFlow() re-loads each flow WITH
    // its publishedVersion relation internally, so eagerly joining publishedVersion
    // here was a wasted load per flow. Select just the id.
    const flows = await this.flowRead.find({
      where: { organizationId },
      select: { flowId: true },
    });
    let flowsScanned = 0;
    let edgesAdded = 0;
    let edgesRemoved = 0;
    let driftDetected = false;

    // ASMISC-4: do NOT re-derive the per-flow delta with a pre/post
    // findOutboundEdges diff — extractEdgesForFlow already computes
    // edgesAdded/edgesRemoved from its in-transaction before/after key-set diff
    // and returns them. Consuming that return drops 2 of the 4 DB round-trips
    // per flow (4×K → 2×K). Run the per-flow extract through a bounded
    // concurrency pool so one slow flow can't serialize the whole org; each
    // extract is already idempotent under its own per-flow advisory lock.
    //
    // svc-18-F6: wrap each flow in try/catch so a single bad flow (corrupt
    // publishedVersion data, advisory-lock timeout) doesn't abort the entire org
    // reconcile and suppress the summary event for all remaining flows.
    let flowErrors = 0;
    await this.mapWithConcurrency(flows, RECONCILE_CONCURRENCY, async (flow) => {
      flowsScanned++;
      try {
        const { edgesAdded: added, edgesRemoved: removed } = await this.extractEdgesForFlow(flow.flowId, organizationId);
        if (added > 0 || removed > 0) {
          driftDetected = true;
          this.events.emit('dependency_graph.drift_detected', { organizationId, flowId: flow.flowId, edgesAdded: added, edgesRemoved: removed });
        }
        edgesAdded += added;
        edgesRemoved += removed;
      } catch (err) {
        flowErrors++;
        this.logger.warn('reconcileOrg: failed to extract edges for flow — continuing', {
          organizationId,
          flowId: flow.flowId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });

    this.events.emit('dependency_graph.reconciled', {
      organizationId,
      flowsScanned,
      edgesAdded,
      edgesRemoved,
      driftDetected,
      ...(flowErrors > 0 ? { flowErrors } : {}),
    });
    return { flowsScanned, edgesAdded, edgesRemoved, driftDetected };
  }

  /**
   * Run `fn` over `items` with at most `concurrency` in flight at once. Small
   * dependency-free bounded pool (avoids pulling in p-limit). Preserves
   * fail-fast semantics: the first rejection propagates after in-flight tasks
   * settle. (ASMISC-4)
   */
  private async mapWithConcurrency<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
    if (items.length === 0) return;
    const limit = Math.max(1, concurrency);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        await fn(items[idx]);
      }
    });
    await Promise.all(workers);
  }

  async purgeBySource(params: { organizationId: string; sourceId: string }): Promise<void> {
    await this.edgeWrite.delete({ organizationId: params.organizationId, sourceId: params.sourceId });
  }

  async purgeByTarget(params: { organizationId: string; targetId: string; targetType?: NodeTypeENUM }): Promise<void> {
    const where: Record<string, unknown> = { organizationId: params.organizationId, targetId: params.targetId };
    if (params.targetType) where.targetType = params.targetType;
    await this.edgeWrite.delete(where);
  }
}
