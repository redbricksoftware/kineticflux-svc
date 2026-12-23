import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

export class PublishFlowDTO {
  @ApiPropertyOptional({
    description: 'The version that is meant to go live: the `draftVersionId` that the client shows. When the draft is another one by now, nothing is published and the answer is 409 FLOW_VERSION_STALE. Omit to publish whatever the draft is.',
    example: '6f2c7e1a-7b1d-4e1d-9f2e-2a8b1c4d6e10',
    type: String,
    format: 'uuid',
  })
  @IsUUID()
  @IsOptional()
  expectedVersionId?: string;
}
