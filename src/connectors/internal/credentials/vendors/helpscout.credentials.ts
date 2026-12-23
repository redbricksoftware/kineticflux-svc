import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, SecretOfInstance } from '../context.js';
import { type ClientCredentialsApp, clientCredentialsToken, isTokenFor, requireKeys } from '../clientCredentialsToken.js';

/** Help Scout: the keys of the app stay here, the runner gets an access token for them (runner-080-02). */
export interface ResolvedHelpScoutCredentials {
  readonly accessToken: string;
}

function appOf(secret: SecretOfInstance): ClientCredentialsApp {
  const { appId, appSecret } = requireKeys(secret, 'Help Scout', ['appId', 'appSecret'], 'the App ID and the App Secret of your Help Scout app');
  return { baseUrl: 'https://api.helpscout.net', clientId: appId, clientSecret: appSecret };
}

export const helpscoutEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'helpscout',
    renewsStoredToken: true,
    storedTokenFits: (secret) => isTokenFor(appOf(secret), secret),
    materialise: async (ctx) => {
      const { accessToken, expiresAt } = await clientCredentialsToken('helpscout', 'Help Scout', ctx, appOf(ctx));
      return { vendor: 'helpscout', authType: ConnectorAuthTypeENUM.API_KEY, creds: { accessToken }, expiresAt };
    },
  },
];
