import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class SetAgentSecretDeliveryDTO {
  @ApiProperty({ description: 'Whether saved secrets that are allowed on agents are sent to the on-prem agents of the organization.', type: Boolean })
  @IsBoolean()
  enabled!: boolean;
}

export class AgentWithoutKeyDTO {
  @ApiProperty({ type: String, format: 'uuid' }) agentId!: string;
  @ApiProperty({ type: String }) name!: string;
}

export class AgentSecretDeliveryDTO {
  @ApiProperty({ type: Boolean }) enabled!: boolean;

  @ApiProperty({ description: 'False while this version of svc cannot encrypt for agents. Turning it on is then refused.', type: Boolean })
  available!: boolean;

  @ApiProperty({
    description: 'Active agents without a key. They go on with their work and get the credentials of connections as before, but no saved secrets until they are enrolled.',
    type: [AgentWithoutKeyDTO],
  })
  agentsWithoutKey!: AgentWithoutKeyDTO[];
}
