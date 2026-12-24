import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length, Matches } from 'class-validator';
import { OauthStartDTO } from './oauthStart.dto.js';

export class ShopifyOauthStartDTO extends OauthStartDTO {
  @ApiProperty({
    description: 'Shopify shop domain — the full *.myshopify.com domain (e.g. my-store.myshopify.com).',
    example: 'my-store.myshopify.com',
  })
  @IsString()
  @Matches(/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.myshopify\.com$/, {
    message: 'shop must be a valid *.myshopify.com domain',
  })
  @Length(1, 128)
  shop!: string;
}
