import { ApiProperty } from '@nestjs/swagger';

export class PlatformFlowRowDTO {
  @ApiProperty() flowId: string;
  @ApiProperty() name: string;
  @ApiProperty() organizationId: string;
  @ApiProperty() organizationName: string;
  @ApiProperty({ nullable: true }) externalOrgId: string | null;
  @ApiProperty({ type: [String] }) connectorVendors: string[];
  @ApiProperty() isActive: boolean;
  @ApiProperty() updatedAt: string;
  @ApiProperty({ nullable: true }) lastRunAt: string | null;
  @ApiProperty({ nullable: true }) lastRunStatus: string | null;
}

export class PlatformFlowListDTO {
  @ApiProperty({ type: [PlatformFlowRowDTO] }) items: PlatformFlowRowDTO[];
  @ApiProperty({ type: String, nullable: true }) nextCursor: string | null;
}

export class PlatformFlowDetailDTO {
  @ApiProperty() flowId: string;
  @ApiProperty() name: string;
  @ApiProperty() organizationId: string;
  @ApiProperty() organizationName: string;
  @ApiProperty({ nullable: true }) externalOrgId: string | null;
  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true }) data: Record<string, unknown> | null;
  @ApiProperty() updatedAt: string;
}
