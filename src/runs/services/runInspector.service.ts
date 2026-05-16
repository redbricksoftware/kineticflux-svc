import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, LatestVertexOutputDTO } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RunErrorDTO } from '../dto/runError.dto';
import { RunVertexOutputDTO } from '../dto/runVertexOutput.dto';

interface RunResult {
  outputs?: Record<string, unknown>;
}

@Injectable()
export class RunInspectorService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsRead: Repository<FlowRun>,
  ) {}

  async getVertexOutput(organizationId: string, flowRunId: string, vertexId: string): Promise<RunVertexOutputDTO> {
    const row = await this.runsRead.findOne({
      where: { flowRunId, organizationId },
    });
    if (!row) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
    const outputs = (row.result as RunResult | null)?.outputs;
    const output = outputs && Object.prototype.hasOwnProperty.call(outputs, vertexId) ? outputs[vertexId] : null;
    return { output: output ?? null };
  }

  async getError(organizationId: string, flowRunId: string): Promise<RunErrorDTO> {
    const row = await this.runsRead.findOne({
      where: { flowRunId, organizationId },
    });
    if (!row) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
    return { error: row.error ?? null };
  }

  /**
   * Returns the most recent FlowRun output for `vertexId` within `(organizationId, flowId)`.
   *
   * Used by the Data Mapper modal's Source pane when its `source` input is
   * wired to an upstream vertex — see spec
   * `meta/docs/superpowers/specs/2026-05-16-data-mapper-upstream-source-design.md`.
   *
   * Strategy: pull the FlowRun rows for the org+flow whose jsonb `result.outputs`
   * has the requested vertexId as a key, newest first, limit 1. Returns a
   * null envelope when no qualifying run exists; callers render the
   * no-run-yet state without distinguishing 404 from empty.
   *
   * Org-scoping: the where-clause includes `organizationId` so the
   * dev-only missing-org-filter guard stays happy.
   */
  async getLatestVertexOutput(
    organizationId: string,
    flowId: string,
    vertexId: string,
  ): Promise<LatestVertexOutputDTO> {
    // Use the `->` chain rather than the `?` jsonb-has-key operator: TypeORM
    // and node-postgres both reserve `?` in raw SQL and require awkward
    // double-escapes. `-> 'outputs' -> :vertexId IS NOT NULL` is equivalent
    // for our case — vertex outputs are always objects (never JSON null) at
    // the time the runner persists FlowRun.result (see worker/handler.ts).
    const row = await this.runsRead
      .createQueryBuilder('run')
      .where('run.organizationId = :organizationId', { organizationId })
      .andWhere('run.flowId = :flowId', { flowId })
      .andWhere("run.result -> 'outputs' -> :vertexId IS NOT NULL", { vertexId })
      .orderBy('run.enqueuedAt', 'DESC')
      .limit(1)
      .getOne();
    if (!row) return { flowRunId: null, output: null, capturedAt: null };
    const outputs = (row.result as RunResult | null)?.outputs;
    const output = outputs?.[vertexId];
    const captured = row.finishedAt ?? row.enqueuedAt;
    return {
      flowRunId: row.flowRunId,
      output: (output as Record<string, unknown>) ?? null,
      capturedAt: captured ? captured.toISOString() : null,
    };
  }
}
