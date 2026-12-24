import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';
import { OauthStartDTO } from './oauthStart.dto.js';
import type { RingcentralEnvironment } from '../services/ringcentralOauth.service.js';

/**
 * Body for POST /organizations/:orgId/connectors/ringcentral/oauth/start.
 *
 * `environment` selects sandbox (platform.devtest.ringcentral.com) vs.
 * production (platform.ringcentral.com). It is embedded in the HMAC-signed
 * state token so the callback uses the matching token endpoint.
 */
export class RingcentralStartDto extends OauthStartDTO {
  @ApiProperty({ enum: ['sandbox', 'production'], description: 'RingCentral environment to authorize against.' })
  @IsEnum(['sandbox', 'production'])
  environment!: RingcentralEnvironment;
}
