import { ApiProperty } from '@nestjs/swagger';

/**
 * Response shape for GET /organizations/:orgId/runs/:flowRunId/error.
 * `error` is null when the run has not terminated FAILED/TIMED_OUT.
 */
export class RunErrorDTO {
  @ApiProperty({
    description: 'The terminal error JSON from FlowRuns.error, or null if the run has not failed.',
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  error!: object | null;
}
