import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches } from 'class-validator';
import { AdminCommunityTemplateRowDTO, type FlowEdge, type FlowNode, RejectCommunityTemplateDTO } from '@kineticflux/shared-dto';

export class CommunityTemplateGraphDTO {
  @ApiProperty({ type: 'array', items: { type: 'object', additionalProperties: true } })
  nodes!: FlowNode[];

  @ApiProperty({ type: 'array', items: { type: 'object', additionalProperties: true } })
  edges!: FlowEdge[];
}

/** One template for a moderator: the queue row with the content he decides on (svc-107-02, D20). */
export class AdminCommunityTemplateDetailDTO extends AdminCommunityTemplateRowDTO {
  @ApiProperty({ type: String, nullable: true, description: 'The icon in the live columns. That of a staged update is in pendingMetadata.' })
  icon!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'The gradient in the live columns, like icon.' })
  gradient!: string | null;

  @ApiProperty({ type: CommunityTemplateGraphDTO, description: 'The graph in the live columns: what the catalog serves, or the graph of a first publish that waits for review.' })
  current!: CommunityTemplateGraphDTO;

  @ApiProperty({ type: CommunityTemplateGraphDTO, nullable: true, description: 'The staged graph of an update. Its name, description, icon, gradient and attribution are in pendingMetadata. Null when no update is staged.' })
  staged!: CommunityTemplateGraphDTO | null;

  @ApiProperty({ description: 'Identifies the content under review. Send it back with approve and reject.' })
  contentVersion!: string;
}

export class ApproveCommunityTemplateDTO {
  @ApiPropertyOptional({ description: 'contentVersion of the detail the moderator looked at. When the content has changed since, the approval is refused with 409.' })
  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-f]{64}$/)
  contentVersion?: string;
}

export class RejectReviewedCommunityTemplateDTO extends RejectCommunityTemplateDTO {
  @ApiPropertyOptional({ description: 'As for approve: when the content has changed since, the rejection is refused with 409.' })
  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-f]{64}$/)
  contentVersion?: string;
}
