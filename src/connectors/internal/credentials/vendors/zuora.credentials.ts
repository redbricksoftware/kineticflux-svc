import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, SecretOfInstance } from '../context.js';
import { isZuoraUrl } from '../../../utils/zuoraUrl.util.js';
import { type ClientCredentialsApp, clientCredentialsToken, isTokenFor, requireKeys } from '../clientCredentialsToken.js';
import { ReconnectException } from '../helpers.js';

/** Zuora: the OAuth client stays here, the runner gets an access token for it (runner-149-03). */
export interface ResolvedZuoraCredentials {
  readonly baseUrl: string;
  readonly accessToken: string;
}

function appOf(secret: SecretOfInstance): ClientCredentialsApp {
  const { baseUrl, clientId, clientSecret } = requireKeys(secret, 'Zuora', ['baseUrl', 'clientId', 'clientSecret'], 'the Client ID and the Client Secret of an OAuth client');
  if (!isZuoraUrl(baseUrl)) {
    throw new ReconnectException(`Zuora ConnectorInstance ${secret.connectorInstanceId} has a Base URL without https`, 'Its Base URL must begin with https://. Open the connection and correct it.');
  }
  return { baseUrl, clientId, clientSecret };
}

export const zuoraEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'zuora',
    renewsStoredToken: true,
    storedTokenFits: (secret) => isTokenFor(appOf(secret), secret),
    materialise: async (ctx) => {
      const app = appOf(ctx);
      const { accessToken, expiresAt } = await clientCredentialsToken('zuora', 'Zuora', ctx, app);
      return { vendor: 'zuora', authType: ConnectorAuthTypeENUM.API_KEY, creds: { baseUrl: app.baseUrl, accessToken }, expiresAt };
    },
  },
];
