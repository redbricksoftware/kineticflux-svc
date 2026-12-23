import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';
import { readMetadataString, ReconnectException } from '../helpers.js';
import { hasAppOf, refreshedAccessToken } from '../refreshedAccessToken.js';
import { docusignApiAddress } from '../../../utils/docusignApiAddress.util.js';

/**
 * A connection through DocuSign's sign-in page (runner-060-03). The same fields as a pasted token gives
 * (API_KEY, the generic arm), but svc renews the token. The refresh token stays here.
 */
export interface ResolvedDocusignOAuth2Credentials {
  readonly accessToken: string;
  readonly accountId: string;
  readonly baseUrl: string;
}

export const docusignEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.DOCUSIGN_OAUTH2,
    renewsStoredToken: true,
    // https://www.docusign.com/blog/developers/authorization-code-grant-refresh-tokens, with the scope `extended`
    refreshTokenDays: 30,
    hasApp: hasAppOf('docusign'),
    materialise: async (ctx) => {
      const metadata = ctx.instance.metadata;
      const accountId = readMetadataString(metadata, 'accountId');
      const baseUrl = docusignApiAddress(readMetadataString(metadata, 'baseUrl'));
      if (!accountId || !baseUrl) {
        throw new ReconnectException(`DocuSign ConnectorInstance ${ctx.connectorInstanceId} has no account or no address of DocuSign. Connect it again through the sign-in page of DocuSign.`, 'Reconnect it through the sign-in page of DocuSign.');
      }
      const accessToken = await refreshedAccessToken(readMetadataString(metadata, 'environment') === 'demo' ? 'docusign-demo' : 'docusign', ctx);
      return { authType: ConnectorAuthTypeENUM.DOCUSIGN_OAUTH2, creds: { accessToken, accountId, baseUrl } };
    },
  },
];
