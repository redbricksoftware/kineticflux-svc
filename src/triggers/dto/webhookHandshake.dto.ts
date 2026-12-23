import { ApiProperty } from '@nestjs/swagger';

export class WebhookHandshakeDTO {
  @ApiProperty({ type: String, description: 'The token as the vendor sent it.' })
  token!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  receivedAt!: string;
}

export class WebhookHandshakesDTO {
  @ApiProperty({ type: Boolean, description: 'Whether the trigger still waits for the secret of its vendor.' })
  awaitsSecret!: boolean;

  @ApiProperty({ type: Boolean, description: 'Whether a new token is kept and shown: true until a request was verified with the secret that was supplied, so also for a while after `awaitsSecret` is false. When false, `handshakes` is empty.' })
  takesTokens!: boolean;

  @ApiProperty({ type: [WebhookHandshakeDTO], description: 'Newest first, at most 5, each for one hour.' })
  handshakes!: WebhookHandshakeDTO[];
}
