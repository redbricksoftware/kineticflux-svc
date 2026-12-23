import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';
import { clientCredentialsToken, requireKeys } from '../clientCredentialsToken.js';
import { ReconnectException } from '../helpers.js';

/** Greenhouse: the OAuth credential for Harvest v3 stays here, the runner gets an access token for it (runner-076-01). */
export interface ResolvedGreenhouseCredentials {
  readonly accessToken: string;
}

export const greenhouseEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'greenhouse',
    materialise: async (ctx) => {
      const { clientId, clientSecret } = requireKeys(ctx, 'Greenhouse', ['clientId', 'clientSecret'], 'the Client ID and the Client Secret of a Harvest V3 (OAuth) credential: Greenhouse no longer accepts Harvest API keys');
      const userId = ctx.instance.metadata?.userId;
      // Greenhouse's IDs are numbers, and a client of our API may send one as it is.
      const actAs = typeof userId === 'number' ? String(userId) : (userId ?? '');
      if (typeof actAs !== 'string') throw new ReconnectException(`Greenhouse ConnectorInstance ${ctx.connectorInstanceId} has a userId that is no ID`, 'Its User ID is not valid. Open the connection and enter the ID of a Greenhouse user.');
      const app = { baseUrl: 'https://auth.greenhouse.io', clientId, clientSecret, ...(actAs ? { actAs } : {}) };
      const { accessToken, expiresAt } = await clientCredentialsToken('greenhouse', 'Greenhouse', ctx, app);
      return { vendor: 'greenhouse', authType: ConnectorAuthTypeENUM.API_KEY, creds: { accessToken }, expiresAt };
    },
  },
];
