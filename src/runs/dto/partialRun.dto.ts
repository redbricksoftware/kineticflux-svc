import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNotEmpty } from 'class-validator';

export class PartialRunRequestDTO {
  @ApiProperty({
    description: 'ID of the target vertex to run up to (inclusive)',
    example: 'vertex-abc-123',
  })
  @IsString()
  @IsNotEmpty()
  targetVertexId: string;
}
