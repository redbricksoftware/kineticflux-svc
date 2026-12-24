import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, RenewingMaterialiseContext } from '../context.js';
import { hasAppOf, refreshedAccessToken } from '../refreshedAccessToken.js';

/** The refresh token of a sign-in stays in svc. */
export interface ResolvedOutreachCredentials {
  readonly accessToken: string;
}

const isSignedIn = ({ refreshToken }: Record<string, unknown>): boolean => Boolean(refreshToken);

async function accessTokenOf(ctx: RenewingMaterialiseContext): Promise<string> {
  if (isSignedIn(ctx.parsed)) return refreshedAccessToken('outreach', ctx);
  const { accessToken } = ctx.parsed;
  if (typeof accessToken !== 'string' || !accessToken) {
    throw new BadRequestException(`Outreach vault secret for ConnectorInstance ${ctx.connectorInstanceId} is missing accessToken`);
  }
  return accessToken;
}

export const outreachEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'outreach',
    // A pasted token has no refresh token: it works until Outreach ends it, after two hours (runner-104-03).
    renewsStoredToken: isSignedIn,
    // https://developers.outreach.io/api/getting-started
    refreshTokenDays: 14,
    hasApp: hasAppOf('outreach'),
    materialise: async (ctx) => ({ vendor: 'outreach', authType: ConnectorAuthTypeENUM.API_KEY, creds: { accessToken: await accessTokenOf(ctx) } }),
  },
];
