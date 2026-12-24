import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

/** Body for POST /organizations/:orgId/connectors/<vendor>/oauth/start. A vendor that needs an entry first extends it. */
export class OauthStartDTO {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'The connection to sign in again for. Only that one is renewed: a sign-in without access to its account is refused and changes nothing. Without it the sign-in is saved for whichever account it is.',
  })
  @IsOptional()
  @IsUUID()
  connectorInstanceId?: string;
}
