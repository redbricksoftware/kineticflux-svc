// svc/src/oauth/services/oauthClient.service.ts
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomBytes } from 'node:crypto';
import * as argon2 from 'argon2';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthClientKindENUM } from '@kineticflux/shared-dto/enums/oauthClient.enum';
import { CustomOAuthError, InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { mayReceiveCode } from '../redirectAddress.js';
import { OauthAuditService } from './oauthAudit.service.js';
import { OAUTH_EVENTS } from '../events/oauth.events.js';

const OPAQUE_401 = () => new UnauthorizedException('invalid client credentials');

/** The length of the columns for the name and the scope; PostgreSQL counts characters. */
const MAX_TEXT = 255;

/** Far more than any app needs, and little enough to store for anybody. (svc-980-05) */
const MAX_REDIRECT_URIS = 20;
const MAX_REDIRECT_URI_LENGTH = 2048;

/** Anybody can register, so what the database would refuse is refused here, as RFC 7591 says it (svc-974-02, svc-979-03). */
function checkText(field: 'client_name' | 'scope' | 'redirect_uris' | 'grant_types', text: string): void {
  // PostgreSQL takes neither a NUL nor, in jsonb, half a surrogate pair.
  if (text.includes('\0') || /\p{Surrogate}/u.test(text)) throw new InvalidClientMetadataError(`${field} contains a character that cannot be stored`);
}

function checkLength(field: 'client_name' | 'scope', text: string): void {
  if ([...text].length > MAX_TEXT) throw new InvalidClientMetadataError(`${field} must have at most ${MAX_TEXT} characters`);
}

function generateClientId(): string {
  return `client_${randomBytes(16).toString('hex')}`;
}

/**
 * OAuth 2.1 client registry (spec C §5) — dynamic client registration (RFC
 * 7591), confidential-client minting, and confidential authentication.
 *
 * Two client kinds:
 * - DYNAMIC: self-registered via `registerDynamicClient`, always public (no
 *   secret) — used for interactive MCP clients (e.g. an IDE or Inspector)
 *   that can't keep a secret.
 * - CONFIDENTIAL: admin-provisioned via `mintConfidentialClient`, holds an
 *   argon2 hash of a server-generated secret — used for the
 *   client_credentials grant (machine-to-machine).
 */
@Injectable()
export class OAuthClientService {
  constructor(
    @InjectRepository(OAuthClient) private readonly clients: Repository<OAuthClient>,
    private readonly audit: OauthAuditService,
  ) {}

  /**
   * RFC 7591 Dynamic Client Registration. **Coerces every registration to a
   * public client** regardless of what the caller requests: no secret is
   * ever minted here, and `token_endpoint_auth_method` is always forced to
   * `'none'`. DCR is an unauthenticated, self-service endpoint — anyone who
   * can reach it can request whatever metadata they like, so it must never
   * be trusted to hand out client_credentials-capable confidential clients.
   * Those are provisioned out-of-band via `mintConfidentialClient` instead.
   */
  async registerDynamicClient(meta: { client_name?: string; redirect_uris: string[]; grant_types?: string[]; scope?: string }): Promise<OAuthClientInformationFull> {
    if (meta.redirect_uris.length < 1 || meta.redirect_uris.length > MAX_REDIRECT_URIS || meta.redirect_uris.some((uri) => uri.length > MAX_REDIRECT_URI_LENGTH)) {
      throw new InvalidClientMetadataError(`redirect_uris must have 1 to ${MAX_REDIRECT_URIS} addresses of at most ${MAX_REDIRECT_URI_LENGTH} characters`);
    }
    if (!meta.redirect_uris.every(mayReceiveCode)) {
      throw new CustomOAuthError('invalid_redirect_uri', 'redirect_uris must be https, http to this computer (localhost, 127.0.0.1, [::1]), or the scheme of an app');
    }
    const clientId = generateClientId();
    const grantTypes = meta.grant_types ?? ['authorization_code', 'refresh_token'];
    const scope = meta.scope ?? 'mcp';
    const clientName = meta.client_name ?? clientId;
    checkText('client_name', clientName);
    checkText('scope', scope);
    checkLength('client_name', clientName);
    checkLength('scope', scope);
    for (const uri of meta.redirect_uris) checkText('redirect_uris', uri);
    for (const type of grantTypes) checkText('grant_types', type);
    const createdAt = new Date();

    await this.clients.save({
      clientId,
      clientSecretHash: null,
      clientSecretExpiresAt: null,
      clientName,
      redirectUris: meta.redirect_uris,
      grantTypes,
      tokenEndpointAuthMethod: 'none',
      scope,
      kind: OAuthClientKindENUM.DYNAMIC,
      organizationId: null,
      mcpServerId: null,
      createdBy: null,
      lastUsedAt: null,
      disabledAt: null,
      createdAt,
    } as Partial<OAuthClient>);

    this.audit.record(OAUTH_EVENTS.CLIENT_REGISTERED, { clientId, kind: OAuthClientKindENUM.DYNAMIC });

    return {
      client_id: clientId,
      client_id_issued_at: Math.floor(createdAt.getTime() / 1000),
      redirect_uris: meta.redirect_uris,
      token_endpoint_auth_method: 'none',
      grant_types: grantTypes,
      client_name: meta.client_name,
      scope,
    };
  }

  /**
   * Admin-provisioned confidential client for the client_credentials grant.
   * The plaintext secret is returned to the caller EXACTLY ONCE — only its
   * argon2 hash is persisted, so this is the only chance the caller ever
   * gets to see it.
   */
  async mintConfidentialClient(input: { organizationId: string; mcpServerId: string; clientName: string; createdBy: string }): Promise<{ clientId: string; clientSecret: string }> {
    const clientId = generateClientId();
    const clientSecret = randomBytes(32).toString('base64url');
    const clientSecretHash = await argon2.hash(clientSecret, { type: argon2.argon2id });

    await this.clients.save({
      clientId,
      clientSecretHash,
      clientSecretExpiresAt: null,
      clientName: input.clientName,
      redirectUris: [],
      grantTypes: ['client_credentials'],
      tokenEndpointAuthMethod: 'client_secret_basic',
      scope: 'mcp',
      kind: OAuthClientKindENUM.CONFIDENTIAL,
      organizationId: input.organizationId,
      mcpServerId: input.mcpServerId,
      createdBy: input.createdBy,
      lastUsedAt: null,
      disabledAt: null,
    } as Partial<OAuthClient>);

    this.audit.record(OAUTH_EVENTS.CLIENT_MINTED, {
      clientId,
      organizationId: input.organizationId,
      mcpServerId: input.mcpServerId,
      createdBy: input.createdBy,
    });

    return { clientId, clientSecret };
  }

  /** PK lookup by clientId. oauth_clients is not a tenant-scoped guard table (a client is not itself tenant data), so a PK-only lookup is fine here. From the primary: a client registers and authorizes in the same moment. */
  async getClientRow(clientId: string): Promise<OAuthClient | null> {
    return this.clients.findOne({ where: { clientId } });
  }

  /**
   * Projects a persisted row to the SDK's client-info shape. NEVER includes secret material — `client_secret` is always omitted.
   *
   * Nor an address where no code may go: a client can have one from before svc-972-01. The SDK then
   * refuses it with a plain 400, whereas it sends an error of `authorize` to that address.
   */
  toSdkClient(row: OAuthClient): OAuthClientInformationFull {
    return {
      client_id: row.clientId,
      client_id_issued_at: Math.floor(row.createdAt.getTime() / 1000),
      redirect_uris: row.redirectUris.filter(mayReceiveCode),
      token_endpoint_auth_method: row.tokenEndpointAuthMethod,
      grant_types: row.grantTypes,
      client_name: row.clientName,
      scope: row.scope,
      ...(row.clientSecretExpiresAt ? { client_secret_expires_at: Math.floor(row.clientSecretExpiresAt.getTime() / 1000) } : {}),
    };
  }

  /**
   * Authenticates a client_credentials request against a CONFIDENTIAL
   * client's hashed secret. Every rejection branch (unknown id, wrong kind,
   * disabled, expired secret, missing hash) is checked BEFORE the argon2
   * verify so a malformed/ineligible request never pays the argon2 cost —
   * argon2.verify runs at most once per call, same guard-ordering discipline
   * as `agents.service.ts#register` and `agentAuth.service.ts#verifyBearer`.
   */
  async authenticateConfidential(clientId: string, clientSecret: string): Promise<OAuthClient> {
    const row = await this.clients.findOne({ where: { clientId } });
    if (!row) throw OPAQUE_401();
    if (row.kind !== OAuthClientKindENUM.CONFIDENTIAL) throw OPAQUE_401();
    if (row.disabledAt) throw OPAQUE_401();
    if (row.clientSecretExpiresAt && row.clientSecretExpiresAt.getTime() < Date.now()) throw OPAQUE_401();
    if (!row.clientSecretHash) throw OPAQUE_401();

    let ok: boolean;
    try {
      ok = await argon2.verify(row.clientSecretHash, clientSecret);
    } catch {
      ok = false;
    }
    if (!ok) throw OPAQUE_401();

    const lastUsedAt = new Date();
    await this.clients.update({ clientId }, { lastUsedAt });
    return { ...row, lastUsedAt };
  }

  /** Sets `disabledAt`. Idempotent — a no-op (not a throw) for an already-disabled or unknown client id. */
  async disableClient(clientId: string): Promise<void> {
    const row = await this.clients.findOne({ where: { clientId } });
    if (!row || row.disabledAt) return;
    await this.clients.update({ clientId }, { disabledAt: new Date() });
    this.audit.record(OAUTH_EVENTS.CLIENT_DISABLED, { clientId });
  }
}
