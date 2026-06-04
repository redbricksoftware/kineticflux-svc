import { ApiProperty } from '@nestjs/swagger';

export class PlatformFlowRowDTO {
  @ApiProperty() flowId!: string;
  @ApiProperty() name!: string;
  @ApiProperty() organizationId!: string;
  @ApiProperty() organizationName!: string;
  @ApiProperty({ nullable: true }) externalOrgId!: string | null;
  @ApiProperty({ type: [String] }) connectorVendors!: string[];
  @ApiProperty() isActive!: boolean;
  @ApiProperty() updatedAt!: string;
  @ApiProperty({ nullable: true }) lastRunAt!: string | null;
  @ApiProperty({ nullable: true }) lastRunStatus!: string | null;
  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'User who last edited the flow (standardFields.modifiedByUserId). Null if never edited or user deleted.' }) lastEditedByUserId!: string | null;
  @ApiProperty({ type: String, nullable: true, description: "Email of the last-editor user, joined for the platform UI's row-level Impersonate prefill." }) lastEditedByEmail!: string | null;
}

export class PlatformFlowListDTO {
  @ApiProperty({ type: [PlatformFlowRowDTO] }) items!: PlatformFlowRowDTO[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}

export class PlatformFlowDetailDTO {
  @ApiProperty() flowId!: string;
  @ApiProperty() name!: string;
  @ApiProperty() organizationId!: string;
  @ApiProperty() organizationName!: string;
  @ApiProperty({ nullable: true }) externalOrgId!: string | null;
  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true }) data!: Record<string, unknown> | null;
  @ApiProperty() updatedAt!: string;
}
