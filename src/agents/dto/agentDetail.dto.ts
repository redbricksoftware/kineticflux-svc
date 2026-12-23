import { ApiPropertyOptional } from '@nestjs/swagger';
import { AgentResponseDto } from '@kineticflux/shared-dto';

export class AgentDetailDTO extends AgentResponseDto {
  /** `lastConnectedAt` and `lastDisconnectedAt` do not tell: a pod that is killed writes no disconnect. (web-057-05) */
  @ApiPropertyOptional({ description: 'Whether the agent holds a live connection to any pod. Absent when that is unknown at the moment.' })
  connected?: boolean;
}
