import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { FlowGraph } from '@kineticflux/shared-dto';
import { Runner } from '@kineticflux/shared-dto/runners/runner.entity';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';

export interface ValidationResult {
  warnings: string[];
  errors: string[];
}

/**
 * A structured enqueue-time validation error. svc-flows-runs-14: replaces the
 * Phase-1-dead `as unknown as string` cast so the object shape is type-checked
 * before Phase 3 makes the LOCAL_FS branch live. The enqueue result `errors`
 * field is a union so existing callers that only read `errors.length` keep
 * working while the structured shape is now honest about what it carries.
 */
export interface ArtifactValidationError {
  type: 'destination_capability_missing';
  vertexId: string;
  kind: DestinationKindENUM;
}

export interface EnqueueValidationResult {
  errors: Array<string | ArtifactValidationError>;
}

/**
 * Validates flow destinations against runner capabilities.
 *
 * Phase 1 scope: The skeleton for LOCAL_FS-on-cloud-runner validation per §13.1.
 * Since IsDestination in shared-dto already rejects SFTP and LOCAL_FS at the
 * DTO layer (Phase 1 validator only accepts S3), this service is mostly a
 * no-op in Phase 1. The walker and validation logic are here for Phase 3
 * readiness.
 *
 * Phase 3 will:
 *   - Enable LOCAL_FS in IsDestination
 *   - Wire runner lookup via flow.executionTargetAgentId
 *   - Enforce selfHosted + LOCAL_FS capability check
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §13.1, §3.2
 */
@Injectable()
export class ArtifactValidationService {
  private readonly logger = new Logger(ArtifactValidationService.name);

  constructor(
    @InjectRepository(Runner, 'read')
    private readonly runnerRead: Repository<Runner>,
  ) {}

  /**
   * Validate artifact destinations at flow-save time (§13.1 rule 1).
   *
   * Returns warnings when a LOCAL_FS destination has no execution target set
   * (save succeeds, flow marked unrunnable). Returns errors when LOCAL_FS is
   * used with a known non-self-hosted runner (save rejected with 422).
   *
   * Phase 1: LOCAL_FS is rejected by IsDestination before reaching here.
   * This method is a no-op but correctly structured for Phase 3.
   */
  // Synchronous in Phase 1; kept Promise-returning per the validator contract
  // (drop no-op async — require-await).
  validateForSave(flowGraph: FlowGraph): Promise<ValidationResult> {
    const result: ValidationResult = { warnings: [], errors: [] };

    const destinations = this.walkFlowGraphForDestinations(flowGraph);
    const localFsDestinations = destinations.filter((d) => d.destination?.kind === DestinationKindENUM.LOCAL_FS);

    if (localFsDestinations.length === 0) {
      return Promise.resolve(result); // Phase 1: always the case since IsDestination blocks LOCAL_FS
    }

    // Phase 3 will add: check flow.executionTargetAgentId and runner.selfHosted
    // For now, emit a warning skeleton (unreachable in Phase 1)
    for (const d of localFsDestinations) {
      result.warnings.push(`Vertex ${d.vertexId} uses LOCAL_FS destination — requires a self-hosted on-prem runner (Phase 3)`);
    }

    return Promise.resolve(result);
  }

  /**
   * Validate artifact destinations at run-enqueue time (§13.1 rule 2).
   *
   * Always rejects LOCAL_FS if the resolved runner doesn't support it.
   * No warning path — this is a hard error.
   *
   * Phase 1: No-op (LOCAL_FS blocked at DTO layer).
   */
  validateForEnqueue(flowGraph: FlowGraph, runner: Runner | null): Promise<EnqueueValidationResult> {
    const destinations = this.walkFlowGraphForDestinations(flowGraph);
    const localFsDestinations = destinations.filter((d) => d.destination?.kind === DestinationKindENUM.LOCAL_FS);

    if (localFsDestinations.length === 0) {
      return Promise.resolve({ errors: [] }); // Phase 1: always the case
    }

    // Phase 3 logic (unreachable in Phase 1)
    if (!runner || !runner.selfHosted || !runner.capabilitiesJson?.includes(DestinationKindENUM.LOCAL_FS as unknown as (typeof runner.capabilitiesJson)[0])) {
      return Promise.resolve({
        errors: localFsDestinations.map(
          (d): ArtifactValidationError => ({
            type: 'destination_capability_missing',
            vertexId: d.vertexId,
            kind: DestinationKindENUM.LOCAL_FS,
          }),
        ),
      });
    }

    return Promise.resolve({ errors: [] });
  }

  /**
   * Walk the flow graph nodes to find vertices with Destination-typed inputs.
   *
   * Components declare destination inputs via a `destinationInputs` manifest hint.
   * Record Artifact sets `destinationInputs: ['destination']`. The walker
   * collects each declared destination from every vertex's `data.destinationInputs`
   * and returns it to the destination validator for credential/quota checks.
   */
  private walkFlowGraphForDestinations(flowGraph: FlowGraph): Array<{ vertexId: string; destination: { kind: string } | null }> {
    const results: Array<{ vertexId: string; destination: { kind: string } | null }> = [];

    if (!flowGraph?.nodes) {
      return results;
    }

    for (const node of flowGraph.nodes) {
      const data = node.data as Record<string, unknown> | null | undefined;
      if (!data) continue;

      // Components declare `destinationInputs` as an array of input names
      // whose values are Destination shapes.
      const destinationInputNames = (data['destinationInputs'] as string[] | undefined) ?? [];
      if (destinationInputNames.length === 0) continue;

      const inputs = (data['inputs'] as Record<string, unknown> | undefined) ?? {};
      for (const inputName of destinationInputNames) {
        const dest = inputs[inputName] as { kind?: string } | null | undefined;
        if (dest?.kind) {
          results.push({
            vertexId: node.id,
            destination: { kind: dest.kind },
          });
        }
      }
    }

    return results;
  }
}
