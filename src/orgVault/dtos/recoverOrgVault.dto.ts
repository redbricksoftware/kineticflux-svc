import { ApiProperty } from '@nestjs/swagger';
import { IsArray, IsString, ArrayMinSize, ArrayMaxSize } from 'class-validator';

export class RecoverOrgVaultDTO {
  @ApiProperty({
    description: 'Shamir recovery shares (minimum threshold shares required).',
    type: [String],
    minItems: 2,
    maxItems: 20,
  })
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(20)
  @IsString({ each: true })
  shares!: string[];
}
