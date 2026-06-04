import { ApiProperty } from '@nestjs/swagger';
import { IsArray, ArrayMinSize, ArrayMaxSize, IsUUID } from 'class-validator';

export class ResolveSecretsDTO {
  @ApiProperty({
    description: 'UUIDs of SecretRef rows to resolve for this run. Maximum 1000 per call.',
    type: [String],
    format: 'uuid',
    minItems: 0,
    maxItems: 1000,
  })
  @IsArray()
  @ArrayMinSize(0)
  @ArrayMaxSize(1000)
  @IsUUID(undefined, { each: true })
  secretRefIds!: string[];
}
