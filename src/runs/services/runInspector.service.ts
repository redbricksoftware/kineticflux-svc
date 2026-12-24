import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FLOW_OUTPUTS_KIND, FlowEdge, FlowNode, FlowRun, FlowRunVertexResult, LatestVertexOutputDTO } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RunErrorDTO } from '../dto/runError.dto.js';
import { RunVertexInputDTO } from '../dto/runVertexInput.dto.js';
import { RunVertexOutputDTO } from '../dto/runVertexOutput.dto.js';
import { withoutNotes } from '../notKept.js';
import { redactSecretsDeep, redactSecretsFromText } from '../../assist/tools/mutation/secret-pattern-detector.js';

interface RunResult {
  kind?: string;
  outputs?: Record<string, unknown>;
}

// Reserved keys on FlowNode.data that are not user inputs — we strip them
// when surfacing static config so the Input tab doesn't show internal meta.
const NODE_DATA_META_KEYS: ReadonlySet<string> = new Set(['componentId', '__handles']);

@Injectable()
export class RunInspectorService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsRead: Repository<FlowRun>,
    @InjectRepository(FlowRunVertexResult, 'read')
    private readonly resultsRead: Repository<FlowRunVertexResult>,
  ) {}

  /**
   * What the vertices gave in a run. When a FlowReturn ended it, `result` has the outputs of the flow
   * instead, by the names it gave them; those of the vertices are only in their own rows (svc-094-04).
   */
  private async outputsOf(organizationId: string, run: FlowRun, vertexIds: string[]): Promise<Map<string, unknown>> {
    const result = run.result as RunResult | null;
    if (result?.kind !== FLOW_OUTPUTS_KIND) {
      const outputs = result?.outputs ?? {};
      return new Map(vertexIds.filter((id) => Object.hasOwn(outputs, id)).map((id) => [id, outputs[id]]));
    }
    // Of a vertex in a loop the last iteration, as in `result`.
    const rows = await this.resultsRead.query<Array<{ vertexId: string; outputPayload: unknown }>>(
      `SELECT DISTINCT ON ("vertexId") "vertexId", "outputPayload"
         FROM "flow_run_vertex_results"
        WHERE "organizationId" = $1 AND "flowRunId" = $2 AND "vertexId" = ANY($3) AND "outputPayload" IS NOT NULL
        ORDER BY "vertexId", ("loopIterationPath" IS NULL) DESC, "eventSeq" DESC`,
      [organizationId, run.flowRunId, vertexIds],
    );
    return new Map(rows.map((row) => [row.vertexId, row.outputPayload]));
  }

  async getVertexOutput(organizationId: string, flowRunId: string, vertexId: string, opts?: { flowId?: string }): Promise<RunVertexOutputDTO> {
    // `result` is select:false (H5); addSelect it back for this output read.
    // svc-07-F1: optional flowId constraint so MCP callers bind to the declared flow.
    const qb = this.runsRead.createQueryBuilder('run').where('run.flowRunId = :flowRunId', { flowRunId }).andWhere('run.organizationId = :organizationId', { organizationId }).addSelect('run.result');
    if (opts?.flowId) qb.andWhere('run.flowId = :flowId', { flowId: opts.flowId });
    const row = await qb.getOne();
    if (!row) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
    return { output: (await this.outputsOf(organizationId, row, [vertexId])).get(vertexId) ?? null };
  }

  /**
   * Reassemble the input the vertex received within this run from the
   * persisted flow snapshot + upstream vertex outputs. See RunVertexInputDTO
   * for the merge contract. Bug #6.
   */
  async getVertexInput(organizationId: string, flowRunId: string, vertexId: string): Promise<RunVertexInputDTO> {
    // flowSnapshot + result are select:false (H5); both are needed to
    // reassemble the vertex input (static node.data + wired upstream outputs).
    const row = await this.runsRead.createQueryBuilder('run').where('run.flowRunId = :flowRunId', { flowRunId }).andWhere('run.organizationId = :organizationId', { organizationId }).addSelect(['run.flowSnapshot', 'run.result']).getOne();
    if (!row) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);

    const snapshot = row.flowSnapshot as { nodes?: FlowNode[]; edges?: FlowEdge[] } | null;
    const node = snapshot?.nodes?.find((n) => n.id === vertexId);
    if (!node) return { input: null };

    // Static config: everything on node.data except reserved meta keys.
    const input: Record<string, unknown> = {};
    const data = node.data as Record<string, unknown> | undefined;
    if (data) {
      for (const [k, v] of Object.entries(data)) {
        if (NODE_DATA_META_KEYS.has(k)) continue;
        input[k] = v;
      }
    }

    // Wired inputs: for each incoming edge, look up the upstream output by
    // handle and write under the target input name. Wired values win on
    // collision (an edge always supersedes any pre-set static value).
    const wiredInputs: string[] = [];
    const incoming = snapshot?.edges?.filter((e) => e.target === vertexId) ?? [];
    const outputs = await this.outputsOf(
      organizationId,
      row,
      incoming.map((e) => e.source),
    );
    for (const e of incoming) {
      if (!e.targetHandle) continue;
      const upstream = outputs.get(e.source) as Record<string, unknown> | undefined;
      if (!upstream) continue;
      const handle = e.sourceHandle ?? undefined;
      const value = handle && Object.prototype.hasOwnProperty.call(upstream, handle) ? upstream[handle] : upstream;
      input[e.targetHandle] = value;
      wiredInputs.push(e.targetHandle);
    }

    return { input, componentId: data?.componentId as string | undefined, wiredInputs };
  }

  async getError(organizationId: string, flowRunId: string, opts?: { flowId?: string }): Promise<RunErrorDTO> {
    // svc-07-F1: optional flowId constraint so MCP callers bind to the declared flow.
    const qb = this.runsRead.createQueryBuilder('run').where('run.flowRunId = :flowRunId', { flowRunId }).andWhere('run.organizationId = :organizationId', { organizationId });
    if (opts?.flowId) qb.andWhere('run.flowId = :flowId', { flowId: opts.flowId });
    const row = await qb.getOne();
    if (!row) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
    // svc-NEW-W4-svc-runerror-not-redacted: apply key-based redaction before
    // returning the error payload. A run error may contain a partial credential
    // value if the agent or runner surfaces raw exception messages. Mirroring the
    // W2.12 / secret-pattern-detector pattern ensures no sensitive field name
    // (apiKey, token, password, etc.) leaks to the caller via this endpoint.
    const rawError = row.error ?? null;
    const redactedError = rawError !== null ? (redactSecretsDeep(rawError) as Record<string, unknown>) : null;
    // WEB-SEC-006/007: redactSecretsDeep only matches whole-value secret-shaped
    // strings (and secret-named keys). A credential interpolated INLINE into a
    // free-text error message or stack frame — e.g. "auth failed with token
    // xoxb-…" — is neither, so it would survive. This endpoint feeds the run-error
    // modal (rendered expanded to any run viewer) and the canvas vertex inspector,
    // so scrub secret-shaped tokens out of the free-text fields too. Runner
    // write-time redaction (redactErrorForDb → redactStack) already strips FS paths
    // from the stack; this closes the inline-secret residual.
    if (redactedError !== null) {
      for (const field of ['message', 'stack'] as const) {
        const value = redactedError[field];
        if (typeof value === 'string') redactedError[field] = redactSecretsFromText(value);
      }
    }
    return { error: redactedError };
  }

  /**
   * Returns the most recent FlowRun output for `vertexId` within `(organizationId, flowId)`.
   *
   * Used by the Data Mapper modal's Source pane when its `source` input is
   * wired to an upstream vertex — see spec
   * `meta/docs/superpowers/specs/2026-05-16-data-mapper-upstream-source-design.md`.
   *
   * Strategy: pull the FlowRun rows for the org+flow whose jsonb `result.outputs`
   * has the requested vertexId as a key, or which a FlowReturn ended and whose
   * row of the vertex has its output, newest first, limit 1. Returns a
   * null envelope when no qualifying run exists; callers render the
   * no-run-yet state without distinguishing 404 from empty.
   *
   * Org-scoping: the where-clause includes `organizationId` so the
   * dev-only missing-org-filter guard stays happy.
   */
  async getLatestVertexOutput(organizationId: string, flowId: string, vertexId: string): Promise<LatestVertexOutputDTO> {
    // Use the `->` chain rather than the `?` jsonb-has-key operator: TypeORM
    // and node-postgres both reserve `?` in raw SQL and require awkward
    // double-escapes. `-> 'outputs' -> :vertexId IS NOT NULL` is equivalent
    // for our case — vertex outputs are always objects (never JSON null) at
    // the time the runner persists FlowRun.result (see worker/handler.ts).
    // svc-flows-runs-15: the (organizationId, flowId, enqueuedAt DESC) ORDER-BY
    // prefix is served by the existing partitioned index
    // `ix_flow_runs_org_flow_enqueued` (InitialSchema migration) — the planner
    // narrows to the newest few rows via the index BEFORE the jsonb
    // `result -> 'outputs' -> :vertexId` filter runs, so no GIN/expression index
    // is needed and this stays an Index Scan (not a Seq Scan) at scale.
    const row = await this.runsRead
      .createQueryBuilder('run')
      .where('run.organizationId = :organizationId', { organizationId })
      .andWhere('run.flowId = :flowId', { flowId })
      .andWhere(
        `CASE WHEN run.result ->> 'kind' = :envelope
              THEN EXISTS (SELECT 1 FROM "flow_run_vertex_results" "vertex" WHERE "vertex"."flowRunId" = "run"."flowRunId" AND "vertex"."organizationId" = "run"."organizationId" AND "vertex"."vertexId" = :vertexId AND "vertex"."outputPayload" IS NOT NULL)
              ELSE run.result -> 'outputs' -> :vertexId IS NOT NULL END`,
        { vertexId, envelope: FLOW_OUTPUTS_KIND },
      )
      // `result` is select:false (H5); the WHERE predicate above works on the
      // raw column regardless, but we read row.result below so addSelect it.
      .addSelect('run.result')
      .orderBy('run.enqueuedAt', 'DESC')
      .limit(1)
      .getOne();
    if (!row) return { flowRunId: null, output: null, capturedAt: null };
    const { output, notKept } = withoutNotes((await this.outputsOf(organizationId, row, [vertexId])).get(vertexId));
    const captured = row.finishedAt ?? row.enqueuedAt;
    return {
      flowRunId: row.flowRunId,
      output,
      capturedAt: captured ? captured.toISOString() : null,
      ...(notKept ? { notKept } : {}),
    };
  }
}
