import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class VerifyOrgTokenDTO {
  @ApiProperty({
    description: 'Org token to verify against the stored vault configuration.',
    minLength: 32,
    maxLength: 512,
  })
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  orgToken!: string;
}
