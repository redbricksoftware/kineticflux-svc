import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { RoleENUM } from '@kineticflux/shared-dto';

const ORGANIZATION_ROLES = [RoleENUM.OWNER, RoleENUM.ADMIN, RoleENUM.OPERATOR, RoleENUM.MEMBER, RoleENUM.VIEWER] as const;

/** Query of GET /organizations/:orgId/memberships. */
export class ListMembershipsQueryDTO {
  @ApiPropertyOptional({ description: "Substring match against the member's name and emailOrUserName (case-insensitive).", example: 'jane', type: String, maxLength: 255 })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  search?: string;

  @ApiPropertyOptional({ description: 'Only members with this role.', enum: ORGANIZATION_ROLES, example: RoleENUM.ADMIN })
  @IsIn(ORGANIZATION_ROLES)
  @IsOptional()
  role?: RoleENUM;

  @ApiPropertyOptional({ description: '1-based page number.', example: 1, type: Number, minimum: 1, maximum: 1_000_000, default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  @IsOptional()
  page?: number;

  @ApiPropertyOptional({ description: 'Items per page (1..200).', example: 20, type: Number, minimum: 1, maximum: 200, default: 20 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  @IsOptional()
  pageSize?: number;
}
