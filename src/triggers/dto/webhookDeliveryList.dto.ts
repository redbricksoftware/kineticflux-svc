import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import { Transform } from 'class-transformer';
import { IsInt, IsOptional, Matches, Max, Min } from 'class-validator';

export class ListWebhookDeliveriesQueryDTO {
  @ApiPropertyOptional({ type: String, description: '`nextBefore` of the page before, as it came. Absent: the newest.' })
  @Matches(/^\d{1,17}\.[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i)
  @IsOptional()
  before?: string;

  @ApiPropertyOptional({ type: Number, default: 50, minimum: 1, maximum: 200 })
  @Transform(({ value }) => (value === undefined || value === null ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(200)
  @IsOptional()
  limit?: number;
}

export class WebhookDeliveryItemDTO {
  @ApiProperty({ type: String, format: 'uuid' })
  webhookDeliveryId!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  receivedAt!: string;

  @ApiProperty({ enum: WebhookDeliveryResultENUM, enumName: 'WebhookDeliveryResultENUM' })
  result!: WebhookDeliveryResultENUM;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'What the event is, as the event filter of the trigger sees it, at most 100 characters. Several, with a comma between them, when the vendor sent them together. Text of the sender: show it as text. Null when the trigger has no event types.',
  })
  eventType!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'The run that the event started. Null for a moment while it is being made.' })
  flowRunId!: string | null;
}

export class UnverifiedDeliveriesDTO {
  @ApiProperty({ enum: WebhookDeliveryResultENUM, enumName: 'WebhookDeliveryResultENUM' })
  result!: WebhookDeliveryResultENUM;

  @ApiProperty({ type: Number, description: 'Among the 1000 newest of the last 24 hours.' })
  count!: number;

  @ApiProperty({ type: String, format: 'date-time' })
  lastReceivedAt!: string;
}

export class WebhookDeliveryListDTO {
  @ApiProperty({ type: [WebhookDeliveryItemDTO], description: 'Newest first.' })
  deliveries!: WebhookDeliveryItemDTO[];

  @ApiProperty({ type: String, nullable: true, description: '`before` for the next page. Null on the last one.' })
  nextBefore!: string | null;

  @ApiProperty({ type: [UnverifiedDeliveriesDTO], description: 'Requests of the last 24 hours that did not prove who sent them, one entry for each result. Anybody who knows the address can cause them, so they are counted and not listed.' })
  unverified!: UnverifiedDeliveriesDTO[];
}
