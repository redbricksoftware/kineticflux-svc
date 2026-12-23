import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';
import { isZuoraUrl } from '../../../utils/zuoraUrl.util.js';
import { clientCredentialsToken, requireKeys } from '../clientCredentialsToken.js';
import { ReconnectException } from '../helpers.js';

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
      if (!isZuoraUrl(baseUrl)) {
        throw new ReconnectException(`Zuora ConnectorInstance ${ctx.connectorInstanceId} has a Base URL without https`, 'Its Base URL must begin with https://. Open the connection and correct it.');
      }
      const { accessToken, expiresAt } = await clientCredentialsToken('zuora', 'Zuora', ctx, { baseUrl, clientId, clientSecret });
      return { vendor: 'zuora', authType: ConnectorAuthTypeENUM.API_KEY, creds: { baseUrl, accessToken }, expiresAt };
    },
  },
];
