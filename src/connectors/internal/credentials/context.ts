import type { Logger } from '@nestjs/common';
import type { ConnectorAuthTypeENUM, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { ConnectorRegistryService } from '../../services/connectorRegistry.service.js';
import type { MarketoTokenService } from '../../services/marketoToken.service.js';
import type { PaypalTokenService } from '../../services/paypalToken.service.js';
import type { SfmcTokenService } from '../../services/sfmcToken.service.js';
import type { SalesforceTokenService } from '../../services/salesforceToken.service.js';
import type { PaylocityTokenService } from '../../services/paylocityToken.service.js';
import type { CventTokenService } from '../../services/cventToken.service.js';
import type { CoupaTokenService } from '../../services/coupaToken.service.js';
import type { DomoTokenService } from '../../services/domoToken.service.js';
import type { SugarcrmTokenService } from '../../services/sugarcrmToken.service.js';
import type { ZoominfoTokenService } from '../../services/zoominfoToken.service.js';
import type { AnaplanTokenService } from '../../services/anaplanToken.service.js';
import type { OneloginTokenService } from '../../services/oneloginToken.service.js';
import type { MicrosoftTokenService } from '../../services/microsoftToken.service.js';
import type { GenericHttpTokenService } from '../../services/genericHttpToken.service.js';
import type { GoogleTokenService } from '../../services/googleToken.service.js';
import type { JiraTokenService } from '../../services/jiraToken.service.js';
import type { QuickbooksTokenService } from '../../services/quickbooksToken.service.js';
import type { ZoomTokenService } from '../../services/zoomToken.service.js';
import type { XeroTokenService } from '../../services/xeroToken.service.js';
import type { ZohoTokenService } from '../../services/zohoToken.service.js';
import type { YotpoTokenService } from '../../services/yotpoToken.service.js';
import type { ShopwareTokenService } from '../../services/shopwareToken.service.js';
import type { ClientCredentialsTokenService } from '../../services/clientCredentialsToken.service.js';
import type { GustoTokenService } from '../../services/gustoToken.service.js';
import type { SquareTokenService } from '../../services/squareToken.service.js';
import type { OauthRefreshTokenService } from '../../services/oauthRefreshToken.service.js';
import type { ResolvedConnectorCredentialsEnvelope } from './envelope.js';

/**
 * Collaborators available to materialisers. Property names are IDENTICAL to
 * ConnectorInstanceInternalService's constructor properties so moved bodies
 * only substitute `this.` → `deps.`.
 */
export interface MaterialiserDeps {
  readonly logger: Logger;
  readonly connectorRegistry: ConnectorRegistryService;
  readonly marketoToken: MarketoTokenService;
  readonly paypalToken: PaypalTokenService;
  readonly sfmcToken: SfmcTokenService;
  readonly salesforceToken: SalesforceTokenService;
  readonly paylocityToken: PaylocityTokenService;
  readonly cventToken: CventTokenService;
  readonly coupaToken: CoupaTokenService;
  readonly domoToken: DomoTokenService;
  readonly sugarcrmToken: SugarcrmTokenService;
  readonly zoominfoToken: ZoominfoTokenService;
  readonly anaplanToken: AnaplanTokenService;
  readonly oneloginToken: OneloginTokenService;
  readonly microsoftToken: MicrosoftTokenService;
  readonly genericHttpToken: GenericHttpTokenService;
  readonly googleToken: GoogleTokenService;
  readonly jiraToken: JiraTokenService;
  readonly quickbooksToken: QuickbooksTokenService;
  readonly zoomToken: ZoomTokenService;
  readonly xeroToken: XeroTokenService;
  readonly zohoToken: ZohoTokenService;
  readonly yotpoToken: YotpoTokenService;
  readonly shopwareToken: ShopwareTokenService;
  readonly clientCredentialsToken: ClientCredentialsTokenService;
  readonly gustoToken: GustoTokenService;
  readonly squareToken: SquareTokenService;
  readonly oauthRefreshToken: OauthRefreshTokenService;
}

export interface MaterialiseContext {
  readonly connectorInstanceId: string;
  readonly organizationId: string;
  readonly instance: ConnectorInstance;
  /** Decrypted + JSON.parsed Vault payload. */
  readonly parsed: Record<string, unknown>;
  readonly secretRef: SecretRef;
  readonly vendor: string | undefined;
  readonly authType: ConnectorAuthTypeENUM;
  readonly deps: MaterialiserDeps;
}

/** For a materialiser that redeems a stored token and stores what replaces it. */
export interface RenewingMaterialiseContext extends MaterialiseContext {
  readonly deps: MaterialiserDeps & {
    /** Stores a renewed credential of the instance that is being resolved; see RotatedSecretStore. */
    readonly secretRefService: { update(organizationId: string, secretRefId: string, payload: { value: string }, actor: string): Promise<unknown> };
  };
}

/** What is known of a connection once its secret is read. */
export type SecretOfInstance = Pick<MaterialiseContext, 'connectorInstanceId' | 'instance' | 'parsed'>;

interface EntryKey {
  readonly authType: ConnectorAuthTypeENUM;
  /** Vendor override — wins over the generic authType entry (e.g. API_KEY + 'trello'). */
  readonly vendor?: string;
}

type Materialise<C extends MaterialiseContext> = (ctx: C) => ResolvedConnectorCredentialsEnvelope | Promise<ResolvedConnectorCredentialsEnvelope>;

/**
 * Only an entry with `renewsStoredToken` can store a credential, and only for it are
 * concurrent resolves of one secret made to wait for each other (svc-029-01). It must
 * keep the expiry in the secret as `accessTokenExpiresAt`, and must not renew earlier than `renewalMarginMs` before it
 * (TOKEN_EXPIRY_SAFETY_MS when that is not given). A function says for which secrets it renews.
 * `hasApp` is false when this deployment has no OAuth app for the vendor: then the stored token is all there is.
 * `refreshTokenDays`: how long a refresh token lives that nothing uses. Before that, SignInRenewalSchedule renews it.
 * Only for a vendor that says so, and that gives the full time again with each renewal.
 * `useSignIn`: for secrets that svc does not renew. Uses the refresh token once, so that its time begins again, and
 * says whether it did; the refresh token must stay the same.
 * `storedTokenFits` is for tokens that end earlier than their expiry says, because the connection was changed.
 */
export type MaterialiserEntry =
  | (EntryKey & { readonly renewsStoredToken?: undefined; readonly materialise: Materialise<MaterialiseContext> })
  | (EntryKey & {
      readonly renewsStoredToken: true | ((secret: Record<string, unknown>) => boolean);
      readonly hasApp?: () => boolean;
      readonly renewalMarginMs?: number;
      readonly refreshTokenDays?: number;
      readonly useSignIn?: (secret: Record<string, unknown>, deps: MaterialiserDeps) => Promise<boolean>;
      readonly storedTokenFits?: (secret: SecretOfInstance) => boolean;
      readonly materialise: Materialise<RenewingMaterialiseContext>;
    });
