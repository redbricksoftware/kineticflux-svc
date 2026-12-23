import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';
import { throwClassifiedMintError } from '../helpers.js';
import type { ShopwareToken } from '../../../services/shopwareToken.service.js';

/**
 * Shopware: the keys of an integration stay here, the runner gets an access token for them (svc-984-01).
 * It is valid for 10 minutes, less than the runner keeps credentials, so the envelope says until when.
 */
export interface ResolvedShopwareCredentials {
  readonly baseUrl: string;
  readonly accessToken: string;
}

export const shopwareEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'shopware',
    materialise: async ({ connectorInstanceId, instance, parsed, deps }) => {
      const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
      const [baseUrl, accessKey, secretKey] = ['baseUrl', 'accessKey', 'secretKey'].map((key) => {
        const value = merged[key];
        // Connections made for the Store API have no `secretKey`.
        if (typeof value !== 'string' || !value) throw new BadRequestException(`Shopware ConnectorInstance ${connectorInstanceId} has no ${key}. Reconnect it with the Access Key ID and the Secret Access Key of an integration.`);
        return value;
      });
      let token: ShopwareToken;
      try {
        token = await deps.shopwareToken.mintToken(baseUrl, accessKey, secretKey);
      } catch (e) {
        throwClassifiedMintError('Shopware', connectorInstanceId, e);
      }
      return { vendor: 'shopware', authType: ConnectorAuthTypeENUM.API_KEY, creds: { baseUrl, accessToken: token.accessToken }, expiresAt: token.expiresAt.toISOString() };
    },
  },
];
