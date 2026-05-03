import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsObject, IsOptional } from 'class-validator';

export class RerunRunRequestDTO {
  @ApiPropertyOptional({
    description:
      'Override the original run inputs. Omit to re-use the parent run inputs.',
    example: {},
  })
  @IsObject()
  @IsOptional()
  inputs?: object;
}
