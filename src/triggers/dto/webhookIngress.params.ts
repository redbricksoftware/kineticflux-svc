import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

/**
 * URL-params for `POST /webhooks/:flowId/:triggerId`. Both must be UUIDs;
 * type-mismatched paths short-circuit at the validator layer with a 400.
 */
export class WebhookIngressParams {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  flowId: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  triggerId: string;
}
