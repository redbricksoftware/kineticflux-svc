import { ApiProperty } from '@nestjs/swagger';
import { IsObject } from 'class-validator';

export class RunVertexRequestDTO {
  @ApiProperty({
    description:
      'Inputs for this single vertex (matches the component inputSchema).',
    example: {},
  })
  @IsObject()
  inputs: object;
}
