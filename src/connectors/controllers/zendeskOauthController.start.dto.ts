import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length, Matches } from 'class-validator';
import { OauthStartDTO } from './oauthStart.dto.js';

export class ZendeskOauthStartDTO extends OauthStartDTO {
  @ApiProperty({
    description: 'Zendesk subdomain — the "acme" in acme.zendesk.com.',
    example: 'acmedev',
  })
  @IsString()
  @Matches(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, {
    message: 'subdomain must match ^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$ — no dots, ASCII only',
  })
  @Length(1, 63)
  subdomain!: string;
}
