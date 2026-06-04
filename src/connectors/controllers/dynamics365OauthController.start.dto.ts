import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUrl, MaxLength } from 'class-validator';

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
 * value that satisfies the `.dynamics.com` suffix but resolves to an internal
 * IP cannot reach a private host.
 */
export class Dynamics365StartDTO {
  @ApiProperty({
    description: 'Dataverse environment base URL — an https URL ending in .dynamics.com (e.g. https://yourorg.crm.dynamics.com).',
    example: 'https://yourorg.crm.dynamics.com',
  })
  @IsString()
  @MaxLength(512)
  @IsUrl({ require_protocol: true, protocols: ['https'] })
  dataverseUrl!: string;
}
