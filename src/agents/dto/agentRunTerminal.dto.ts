import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, Min } from 'class-validator';
import { RunTerminalDto } from '@kineticflux/shared-dto';

/** What an on-prem agent reports at the end of a run. */
export class AgentRunTerminalDto extends RunTerminalDto {
  @ApiPropertyOptional({
    type: Boolean,
    description:
      'May the whole run be started again after this failure? svc starts it from the first step, so this is false as soon as a step has written something, or may have. ' +
      'An agent that does not send it (older than 2026-12) can not say, and its run is not repeated.',
  })
  @IsOptional()
  @IsBoolean()
  retryable?: boolean;

  @ApiPropertyOptional({
    type: Number,
    description: 'The attempt that this report is about, from the run snapshot. An agent sends a report again when it got no answer; by then a later attempt may have begun, which the report must not end. Not sent by agents older than 2026-12.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  attempt?: number;
}
