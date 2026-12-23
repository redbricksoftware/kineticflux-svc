import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';
import { clientCredentialsToken, requireKeys } from '../clientCredentialsToken.js';

/** Help Scout: the keys of the app stay here, the runner gets an access token for them (runner-080-02). */
export interface ResolvedHelpScoutCredentials {
  readonly accessToken: string;
}

export const helpscoutEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'helpscout',
    materialise: async (ctx) => {
      const { appId, appSecret } = requireKeys(ctx, 'Help Scout', ['appId', 'appSecret'], 'the App ID and the App Secret of your Help Scout app');
      const { accessToken, expiresAt } = await clientCredentialsToken('helpscout', 'Help Scout', ctx, { baseUrl: 'https://api.helpscout.net', clientId: appId, clientSecret: appSecret });
      return { vendor: 'helpscout', authType: ConnectorAuthTypeENUM.API_KEY, creds: { accessToken }, expiresAt };
    },
  },
];
