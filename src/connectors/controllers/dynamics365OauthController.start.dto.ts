import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUrl, MaxLength } from 'class-validator';
import { OauthStartDTO } from './oauthStart.dto.js';

/**
 * Body for POST /organizations/:orgId/connectors/dynamics365/oauth/start.
 *
 * dataverseUrl is required and travels through HMAC-signed state to the
 * callback, where it lands on ConnectorInstance.metadata so the runner-side
 * client can read it. The OAuth scope is derived from this URL.
 *
 * NOTE: `@IsUrl` only validates URL shape (https scheme, ≤512 chars). The
 * controller additionally SSRF-guards the host (DNS-resolving
 * `assertPublicUrlAsync`) before constructing the authorize URL, so a crafted
 * value that is named like a Dataverse host but resolves to an internal
 * IP cannot reach a private host.
 */
export class Dynamics365StartDTO extends OauthStartDTO {
  @ApiProperty({
    description: 'Dataverse environment base URL — such as https://yourorg.crm.dynamics.com or https://yourorg.crm4.dynamics.com.',
    example: 'https://yourorg.crm.dynamics.com',
  })
  @IsString()
  @MaxLength(512)
  @IsUrl({ require_protocol: true, protocols: ['https'] })
  dataverseUrl!: string;
}
