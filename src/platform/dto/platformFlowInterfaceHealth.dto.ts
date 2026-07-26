import { ApiProperty } from '@nestjs/swagger';
import { MCP_FLOW_INELIGIBILITY_REASONS, type McpFlowIneligibilityReason } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';

/** One flow whose PUBLISHED interface no longer derives to a schema. */
export class PlatformFlowInterfaceHealthRowDTO {
  @ApiProperty() organizationId!: string;
  @ApiProperty() organizationName!: string;
  @ApiProperty({ nullable: true }) externalOrgId!: string | null;
  @ApiProperty() flowId!: string;
  @ApiProperty() flowName!: string;
  @ApiProperty() publishedVersionId!: string;

  @ApiProperty({ enum: MCP_FLOW_INELIGIBILITY_REASONS, description: 'Always SCHEMA_UNDERIVABLE today — typed against the shared vocabulary so a future silent-failure mode can be listed here too.' })
  reason!: McpFlowIneligibilityReason;

  @ApiProperty({ description: 'Why derivation failed — names the offending field and its rejected type.' })
  detail!: string;

  @ApiProperty({ description: 'Whether an ENABLED schedule trigger points at this flow. True means scheduled runs are silently not firing.' })
  hasEnabledSchedule!: boolean;

  @ApiProperty({ description: 'How many MCP servers in the org would expose this flow but cannot. >0 means a tool vanished from tools/list.' })
  affectedMcpServerCount!: number;
}

export class PlatformFlowInterfaceHealthListDTO {
  @ApiProperty({ type: [PlatformFlowInterfaceHealthRowDTO] }) items!: PlatformFlowInterfaceHealthRowDTO[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
