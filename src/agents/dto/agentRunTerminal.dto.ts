import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';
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
}
