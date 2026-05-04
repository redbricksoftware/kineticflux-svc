import { ApiProperty } from '@nestjs/swagger';

/**
 * Response shape for GET /organizations/:orgId/runs/:flowRunId/vertices/:vertexId/output.
 * `output` is null when the run is in-flight or the vertex never produced output.
 */
export class RunVertexOutputDTO {
  @ApiProperty({
    description: 'The component output for this vertex from FlowRuns.result.outputs[vertexId], or null if not yet available.',
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  output: unknown | null;
}
