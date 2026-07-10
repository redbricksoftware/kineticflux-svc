import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/** Query params for GET /organizations/:orgId/templates/community (community-templates Task 7). */
export class ListCommunityTemplatesQueryDTO {
  @ApiPropertyOptional({ description: 'Max rows to return (1..100, default 30).', example: 30, type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ description: 'Opaque pagination cursor from a previous response.', type: String })
  @IsOptional()
  @IsString()
  cursor?: string;
}
