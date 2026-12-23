import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class SetAllowedOnAgentsDTO {
  @ApiProperty({ description: 'Whether flows that run on an on-prem agent may use this secret. Its value then leaves the cloud.', type: Boolean })
  @IsBoolean()
  allowedOnAgents!: boolean;
}
