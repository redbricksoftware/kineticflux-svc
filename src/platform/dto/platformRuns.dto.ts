import { ApiProperty } from '@nestjs/swagger';

export class PlatformFailedRunRowDTO {
  @ApiProperty() flowRunId!: string;
  @ApiProperty() organizationId!: string;
  @ApiProperty() organizationName!: string;
  @ApiProperty({ nullable: true }) externalOrgId!: string | null;
  @ApiProperty() flowId!: string;
  @ApiProperty() flowName!: string;
  @ApiProperty() status!: 'FAILED';
  // SVC-BUG-214: null for a run that FAILED before a worker claimed it
  // (e.g. stale-QUEUED reconciliation) — startedAt is never set in that case.
  @ApiProperty({ nullable: true }) startedAt!: string | null;
  @ApiProperty({ nullable: true }) finishedAt!: string | null;
  @ApiProperty({
    description: 'Error info derived from FlowRun.error jsonb. Null if no error was recorded.',
    type: Object,
    nullable: true,
    example: { type: 'TimeoutError', message: 'connector timed out after 30s' },
  })
  error!: { type: string | null; message: string | null } | null;
}

export class PlatformFailedRunsListDTO {
  @ApiProperty({ type: [PlatformFailedRunRowDTO] }) items!: PlatformFailedRunRowDTO[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
