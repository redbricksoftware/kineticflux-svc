import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

/**
 * URL-params for `POST /webhooks/:flowId/:triggerId`. Both must be UUIDs;
 * type-mismatched paths short-circuit at the validator layer with a 400.
 */
export class WebhookIngressParams {
  @ApiProperty({
    description: 'Owning flow id.',
    example: '22222222-2222-2222-2222-222222222222',
    type: String,
    format: 'uuid',
  })
  @IsUUID()
  flowId!: string;

  @ApiProperty({
    description: 'Trigger id.',
    example: '7e2c4a30-7b9c-4f8a-9c1e-1234567890ab',
    type: String,
    format: 'uuid',
  })
  @IsUUID()
  triggerId!: string;
}
