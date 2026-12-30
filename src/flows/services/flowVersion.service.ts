import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConnectorInstanceUsage, FlowVersion, FlowVersionDetailDTO, FlowVersionRowDTO, type FlowGraph, type FlowNode, type ValidationError } from '@kineticflux/shared-dto';
import { EntityManager, QueryFailedError, Repository } from 'typeorm';
import { type KnownStep, knownSteps } from '../stepVersions.js';
import { connectorInputsOf } from './connectorInputs.js';
import { computeFlowInterface } from './flowInterface.util.js';

/** Postgres unique-violation SQLSTATE. */
const PG_UNIQUE_VIOLATION = '23505';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export interface CreateVersionInput {
  organizationId: string;
  flowId: string;
  createdByUserId: string;
  data: FlowGraph;
  /** Used during migration backfill — override the version number instead of computing MAX+1. */
  overrideVersionNumber?: number;
}

interface ConnectorVertex {
  connectorInstanceId: string;
  vertexId: string;
  vertexName: string;
  inputName: string;
}

/** The connector inputs of a graph that hold a connector instance. */
function connectorVertices(graph: FlowGraph): ConnectorVertex[] {
  return (graph?.nodes ?? []).flatMap((node) => {
    const vertexId = node?.id;
    if (typeof vertexId !== 'string' || !vertexId) return [];
    const data = (node.data ?? {}) as Record<string, unknown>;
    const vertexName = (typeof data.label === 'string' && data.label.trim()) || vertexId;
    return connectorInputsOf(data).map((input) => ({ ...input, vertexId, vertexName }));
  });
}

@Injectable()
export class FlowVersionService {
  constructor(
    @InjectRepository(FlowVersion)
    private readonly versionWrite: Repository<FlowVersion>,
    @InjectRepository(FlowVersion, 'read')
    private readonly versionRead: Repository<FlowVersion>,
  ) {}

  /**
   * Creates a new version row inside an already-open transaction.
   * Computes versionNumber = MAX(versionNumber)+1 under transaction isolation.
   * If `overrideVersionNumber` is provided it is used directly (for backfill).
   */
  async createNewVersion(em: EntityManager, input: CreateVersionInput): Promise<FlowVersion> {
    let versionNumber: number;

    if (input.overrideVersionNumber !== undefined) {
      versionNumber = input.overrideVersionNumber;
    } else {
      // Compute next number inside the transaction to leverage row-level locking
      // that the caller has already acquired (SELECT ... FOR UPDATE on the flow row).
      const result = await em.query<Array<{ next: number }>>(`SELECT COALESCE(MAX("versionNumber"), 0) + 1 AS next FROM "flow_versions" WHERE "flowId" = $1`, [input.flowId]);
      versionNumber = Number(result[0]?.next ?? 1);
    }

    const { interface: flowInterface, normalizedData } = computeFlowInterface(input.data);

    const version = em.create(FlowVersion, {
      organizationId: input.organizationId,
      flowId: input.flowId,
      versionNumber,
      data: normalizedData,
      flowInterface,
      publishedAt: null,
      createdByUserId: input.createdByUserId,
    });

    // The (flowId, versionNumber) UNIQUE constraint (UQ_9ff21dc4…) backs this insert.
    // Even under the caller's FOR UPDATE on the flow row, a concurrent revert/backfill
    // can collide on a versionNumber — surface that as a 409 retry/conflict, not a 500.
    let saved: FlowVersion;
    try {
      saved = await em.save(FlowVersion, version);
    } catch (err) {
      if (err instanceof QueryFailedError && (err.driverError as { code?: string } | undefined)?.code === PG_UNIQUE_VIOLATION) {
        throw new ConflictException({ code: 'FLOW_VERSION_CONFLICT', message: `A version ${versionNumber} already exists for flow ${input.flowId}; retry.` });
      }
      throw err;
    }

    // Spec §3.2 (b): materialize connector_instance_usages for this version
    // in the same transaction. listUsage joins against this table instead of
    // re-scanning data.nodes on every read.
    await this.syncConnectorInstanceUsages(em, input.organizationId, input.flowId, saved.flowVersionId, normalizedData);

    return saved;
  }

  /**
   * These steps as the flow last held them, once for each component that a step had. Reads every version of
   * the flow, so only for steps that its current version does not have.
   */
  async lastStoredSteps(em: EntityManager, organizationId: string, flowId: string, stepIds: string[]): Promise<KnownStep[]> {
    const rows = await em.query<Array<{ id: string; componentId: string; componentVersion: unknown }>>(
      `SELECT DISTINCT ON (1, 2) node->>'id' AS "id", node->'data'->>'componentId' AS "componentId", node->'data'->'componentVersion' AS "componentVersion"
         FROM "flow_versions" v
         CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(v."data"->'nodes') WHEN 'array' THEN v."data"->'nodes' ELSE '[]'::jsonb END) node
        WHERE v."flowId" = $1 AND v."organizationId" = $2 AND node->>'id' = ANY($3::text[]) AND node->'data'->>'componentId' IS NOT NULL
        ORDER BY 1, 2, v."versionNumber" DESC`,
      [flowId, organizationId, stepIds],
    );
    return knownSteps(rows.map(({ id, ...data }) => ({ id, data }) as unknown as FlowNode));
  }

  /**
   * Replace junction rows for a given flowVersionId with the set extracted
   * from the graph's nodes. Per-version rows are immutable in practice —
   * this method exists primarily for re-runs during backfill or repair, but
   * is also safe as an idempotent insert when called from createNewVersion.
   *
   * Inputs:
   *  - em: open EntityManager (caller owns the transaction)
   *  - flowVersionId: the just-saved flow_version row
   *  - graph: the same FlowGraph that was persisted on the version
   *
   * Side effects: rewrites all junction rows whose flowVersionId matches.
   */
  async syncConnectorInstanceUsages(em: EntityManager, organizationId: string, flowId: string, flowVersionId: string, graph: FlowGraph): Promise<void> {
    await em.delete(ConnectorInstanceUsage, { flowVersionId });

    if (!graph?.nodes?.length) return;

    const vertices = connectorVertices(graph);
    // A draft may name a connection that is gone, or (pasted) one of another organization.
    const existing = await this.lockExisting(em, organizationId, vertices);
    // One row per vertex and instance, also if two inputs of the step hold the same one.
    const rows = new Map(
      vertices.filter((v) => existing.has(v.connectorInstanceId)).map(({ vertexId, vertexName, connectorInstanceId }) => [`${connectorInstanceId} ${vertexId}`, { organizationId, flowId, flowVersionId, vertexId, vertexName, connectorInstanceId }]),
    );
    if (rows.size === 0) return;
    await em.insert(ConnectorInstanceUsage, [...rows.values()]);
  }

  /**
   * Keeps the connector instances of a graph from being deleted until the caller's
   * transaction ends; a delete that is already going on is awaited. Call it before the
   * graph goes live. Answers 422, with the steps concerned, when an instance does not
   * exist (any more). A draft may be saved without it (D55 is open).
   */
  async lockConnectorInstances(em: EntityManager, organizationId: string, graph: FlowGraph): Promise<void> {
    const vertices = connectorVertices(graph);
    const existing = await this.lockExisting(em, organizationId, vertices);
    const missing = vertices.filter((v) => !existing.has(v.connectorInstanceId));
    if (missing.length === 0) return;
    throw new UnprocessableEntityException({
      message: `Flow graph invalid: the connection of ${[...new Set(missing.map((v) => `"${v.vertexName}"`))].join(', ')} no longer exists. Choose another one there.`,
      errors: missing.map(({ vertexId, inputName }): ValidationError => ({ code: 'MISSING_REQUIRED_INPUT', nodeId: vertexId, inputName })),
    });
  }

  private async lockExisting(em: EntityManager, organizationId: string, vertices: ConnectorVertex[]): Promise<Set<string>> {
    if (vertices.length === 0) return new Set();
    // KEY SHARE conflicts with the FOR UPDATE of ConnectorInstanceService.delete, but not with edits.
    const found = await em.query<{ connectorInstanceId: string }[]>(`SELECT "connectorInstanceId" FROM connector_instances WHERE "organizationId" = $1 AND "connectorInstanceId" = ANY($2::uuid[]) ORDER BY "connectorInstanceId" FOR KEY SHARE`, [
      organizationId,
      vertices.map((v) => v.connectorInstanceId),
    ]);
    return new Set(found.map((row) => row.connectorInstanceId));
  }

  /**
   * Lists versions for a flow in descending versionNumber order.
   * Uses keyset pagination via `before` (a flowVersionId cursor).
   */
  async listForFlow(organizationId: string, flowId: string, limit: number = DEFAULT_LIMIT, before?: string): Promise<{ items: FlowVersionRowDTO[]; hasMore: boolean }> {
    const clampedLimit = Math.min(limit, MAX_LIMIT);

    let beforeVersionNumber: number | undefined;
    if (before) {
      const cursor = await this.versionRead.findOne({
        where: { flowVersionId: before, flowId, organizationId },
        select: { versionNumber: true },
      });
      if (!cursor) {
        // Invalid cursor — just ignore it and return from the top.
        beforeVersionNumber = undefined;
      } else {
        beforeVersionNumber = cursor.versionNumber;
      }
    }

    const qb = this.versionRead
      .createQueryBuilder('v')
      // Project AWAY the `data` jsonb (the full flow graph — can be hundreds of
      // KB per version). The list view (toRowDTO) never reads it; loading it for
      // every row turns a version-history page into megabytes of graph JSON.
      // The full payload is served by findDetailScoped(). (M13)
      .select(['v.flowVersionId', 'v.flowId', 'v.organizationId', 'v.versionNumber', 'v.publishedAt', 'v.createdByUserId', 'v.standardFields.createdDate'])
      .where('v."flowId" = :flowId', { flowId })
      .andWhere('v."organizationId" = :organizationId', { organizationId })
      .orderBy('v."versionNumber"', 'DESC')
      .take(clampedLimit + 1); // fetch one extra to determine hasMore

    if (beforeVersionNumber !== undefined) {
      qb.andWhere('v."versionNumber" < :before', { before: beforeVersionNumber });
    }

    const rows = await qb.getMany();
    const hasMore = rows.length > clampedLimit;
    const items = rows.slice(0, clampedLimit).map((v) => toRowDTO(v));

    return { items, hasMore };
  }

  /**
   * Returns a version with its full graph payload, scoped to org+flow.
   * Throws NotFoundException if not found (org-scoped; never differentiate "wrong org" from "not found").
   */
  async findDetailScoped(organizationId: string, flowId: string, flowVersionId: string): Promise<FlowVersionDetailDTO> {
    const v = await this.versionRead.findOne({
      where: { flowVersionId, flowId, organizationId },
    });
    if (!v) throw new NotFoundException(`FlowVersion ${flowVersionId} not found`);
    return toDetailDTO(v);
  }
}

// ─── Mapping helpers ──────────────────────────────────────────────────────────

export function toRowDTO(v: FlowVersion): FlowVersionRowDTO {
  return {
    flowVersionId: v.flowVersionId,
    flowId: v.flowId,
    organizationId: v.organizationId,
    versionNumber: v.versionNumber,
    publishedAt: v.publishedAt ?? null,
    createdByUserId: v.createdByUserId,
    createdAt: v.standardFields?.createdDate ?? null,
  };
}

export function toDetailDTO(v: FlowVersion): FlowVersionDetailDTO {
  return {
    ...toRowDTO(v),
    data: v.data,
  };
}
