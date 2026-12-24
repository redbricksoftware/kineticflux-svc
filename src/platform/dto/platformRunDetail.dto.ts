import { ApiProperty } from '@nestjs/swagger';
import { RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';

export class PlatformRunDetailDTO {
  @ApiProperty({ description: 'Unique flow-run identifier', type: String, format: 'uuid' })
  flowRunId!: string;

  @ApiProperty({ description: 'Owning organization id', type: String, format: 'uuid' })
  organizationId!: string;

  @ApiProperty({ description: 'Owning organization name' })
  organizationName!: string;

  @ApiProperty({ description: 'External org id from the organization record', nullable: true, type: String })
  externalOrgId!: string | null;

  @ApiProperty({ description: 'Flow id being executed', type: String, format: 'uuid' })
  flowId!: string;

  @ApiProperty({ description: 'Flow name at the time of the run' })
  flowName!: string;

  @ApiProperty({ description: 'FlowVersion id used for this run; null for pre-versioning runs', nullable: true, type: String, format: 'uuid' })
  flowVersionId!: string | null;

  @ApiProperty({ enum: RunStatusENUM, enumName: 'RunStatusENUM', description: 'Current run lifecycle status' })
  status!: RunStatusENUM;

  @ApiProperty({ enum: RunTriggerENUM, enumName: 'RunTriggerENUM', description: 'How this run was initiated' })
  triggeredBy!: RunTriggerENUM;

  @ApiProperty({ description: 'ISO 8601 timestamp of when the run was enqueued', type: String, format: 'date-time' })
  enqueuedAt!: string;

  @ApiProperty({ description: 'ISO 8601 timestamp of when the worker began executing; null until claimed', nullable: true, type: String, format: 'date-time' })
  startedAt!: string | null;

  @ApiProperty({ description: 'ISO 8601 timestamp of when the run reached a terminal state; null until finished', nullable: true, type: String, format: 'date-time' })
  finishedAt!: string | null;

  @ApiProperty({ description: 'Current attempt number (1-based, including the first try)', type: Number })
  attempt!: number;

  @ApiProperty({ description: 'Maximum retry attempts (including the first try)', type: Number })
  maxRetries!: number;

  @ApiProperty({
    description: 'Sum of costMicros across all vertex rows for this run (bigint serialized as string)',
    type: String,
    example: '4231',
  })
  totalCostMicros!: string;

  @ApiProperty({ description: 'How many model calls of this run have a price that is not known. When it is not 0, totalCostMicros is only the known part of the cost.', type: Number, example: 0 })
  unpricedCallCount!: number;

  @ApiProperty({
    description: 'Error info derived from FlowRun.error jsonb. Null if no error was recorded.',
    type: Object,
    nullable: true,
    example: { type: 'TimeoutError', message: 'connector timed out after 30s' },
  })
  error!: { type: string | null; message: string | null } | null;
}
