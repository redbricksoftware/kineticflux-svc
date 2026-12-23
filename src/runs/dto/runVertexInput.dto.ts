import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Response shape for GET /organizations/:orgId/runs/:flowRunId/vertices/:vertexId/input.
 *
 * Server-side reconstruction (bug #6): the runner does not persist per-vertex
 * inputs separately. We reassemble the input the user is asking about from:
 *   1. Static node.data from FlowRun.flowSnapshot (the literal values the
 *      user set on the canvas — secret refs, dropdowns, strings, etc.), and
 *   2. Wired-input values from FlowRun.result.outputs[upstreamVertexId]
 *      indexed by the edge's sourceHandle, written back under the target
 *      input's name (the edge's targetHandle).
 *
 * Wired inputs win over static inputs on a name collision (a wired edge
 * overwrites any pre-set value of the same input). The view is intentionally
 * PRE-substitution — placeholder-substitution that components apply inside
 * build() is not reflected here. The runner enhancement that would expose
 * post-substitution input precisely (see spec §10.2 inputSummary) is
 * deferred.
 */
export class RunVertexInputDTO {
  @ApiProperty({
    description: "The reconstructed input the vertex received: static node.data merged with upstream outputs by edge. Null when the run isn't found or the vertex isn't in the snapshot.",
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  input!: Record<string, unknown> | null;

  @ApiPropertyOptional({ description: 'The component of the vertex.', type: String })
  componentId?: string;

  @ApiPropertyOptional({ description: 'The names in `input` whose values came from other vertices.', type: [String] })
  wiredInputs?: string[];
}
