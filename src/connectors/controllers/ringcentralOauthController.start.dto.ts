import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';
import type { RingcentralEnvironment } from '../services/ringcentralOauth.service.js';

/**
 * Body for POST /organizations/:orgId/connectors/ringcentral/oauth/start.
 *
 * `environment` selects sandbox (platform.devtest.ringcentral.com) vs.
 * production (platform.ringcentral.com). It is embedded in the HMAC-signed
 * state token so the callback uses the matching token endpoint.
 *
 * (The previously-accepted `connectorInstanceId` field was removed — it was
 * written into the state payload but never read back at callback time, so it
 * was dead. There is no reconnect path that consumes it.)
 */
export class RingcentralStartDto {
  @ApiProperty({ enum: ['sandbox', 'production'], description: 'RingCentral environment to authorize against.' })
  @IsEnum(['sandbox', 'production'])
  environment!: RingcentralEnvironment;
}
