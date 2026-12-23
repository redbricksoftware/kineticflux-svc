import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';
import { clientCredentialsToken, requireKeys } from '../clientCredentialsToken.js';

/** Zuora: the OAuth client stays here, the runner gets an access token for it (runner-149-03). */
export interface ResolvedZuoraCredentials {
  readonly baseUrl: string;
  readonly accessToken: string;
}

export const zuoraEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'zuora',
    materialise: async (ctx) => {
      const { baseUrl, clientId, clientSecret } = requireKeys(ctx, 'Zuora', ['baseUrl', 'clientId', 'clientSecret'], 'the Client ID and the Client Secret of an OAuth client');
      const { accessToken, expiresAt } = await clientCredentialsToken('zuora', 'Zuora', ctx, { baseUrl, clientId, clientSecret });
      return { vendor: 'zuora', authType: ConnectorAuthTypeENUM.API_KEY, creds: { baseUrl, accessToken }, expiresAt };
    },
  },
];
