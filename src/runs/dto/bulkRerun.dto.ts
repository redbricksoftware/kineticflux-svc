import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsDateString, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class BulkRerunRequestDTO {
  @ApiProperty({ description: 'IDs of FlowRuns to rerun', type: [String], maxItems: 100 })
  @IsArray()
  @IsUUID('all', { each: true })
  @ArrayMaxSize(100)
  flowRunIds!: string[];
}

export class RerunFailedRequestDTO {
  @ApiPropertyOptional({ description: 'Start of time window (ISO8601). Default: 24h ago.', type: String })
  @IsOptional()
  @IsDateString()
  since?: string;

  @ApiPropertyOptional({ description: 'End of time window (ISO8601). Default: now.', type: String })
  @IsOptional()
  @IsDateString()
  until?: string;

  @ApiPropertyOptional({ description: 'The `next` of the answer before, to go on behind the runs that it looked at. `since` and `until` are then not read: those of the first request stay.', type: String })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  after?: string;
}

export class BulkRerunResponseDTO {
  @ApiProperty({ description: 'IDs of newly created FlowRuns', type: [String] })
  accepted!: string[];

  @ApiProperty({ description: 'Runs that could not be rerun, with a code where there is one. ALREADY_RERUN: rerun the newer run instead, which is `rerunFlowRunId`.', type: 'array' })
  rejected!: Array<{ flowRunId: string; reason: string; code?: string; rerunFlowRunId?: string }>;

  @ApiPropertyOptional({ description: 'rerun-bulk: the runs that were over the limit of new runs per minute. Nothing was done with them: send them again in the next minute.', type: [String] })
  deferred?: string[];

  @ApiPropertyOptional({ description: 'rerun-failed: there are more failed runs. Send it as `after`, in the next minute when the limit of new runs was reached. Null: these were all.', type: String, nullable: true })
  next?: string | null;
}
