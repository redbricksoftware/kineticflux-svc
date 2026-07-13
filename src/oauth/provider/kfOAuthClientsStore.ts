// svc/src/oauth/provider/kfOAuthClientsStore.ts
import { Injectable } from '@nestjs/common';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { OAuthClientService } from '../services/oauthClient.service.js';

/**
 * SDK bridge (spec C task 8): implements the MCP SDK's
 * `OAuthRegisteredClientsStore` over `OAuthClientService`. The
 * `mcpAuthRouter` (task 9) reads/writes clients exclusively through this store,
 * so it is the single place the SDK's DB-agnostic client contract meets our
 * persisted `oauth_clients` rows.
 */
@Injectable()
export class KfOAuthClientsStore implements OAuthRegisteredClientsStore {
  constructor(private readonly clients: OAuthClientService) {}

  /**
   * Looks up a client by id and projects it to the SDK shape. A missing row OR
   * a disabled one (`disabledAt` set) resolves to `undefined` — the SDK treats
   * that as "unknown client" and rejects the request, so a disabled client can
   * neither authorize nor exchange. (Disabled is filtered HERE rather than in
   * `getClientRow`, which stays a plain PK read for the confidential-auth path
   * that needs to distinguish disabled from missing.)
   */
  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const row = await this.clients.getClientRow(clientId);
    if (!row || row.disabledAt) return undefined;
    return this.clients.toSdkClient(row);
  }

  /**
   * RFC 7591 Dynamic Client Registration. Delegates to
   * `registerDynamicClient`, which coerces every registration to a PUBLIC
   * client (no secret, `token_endpoint_auth_method: 'none'`) regardless of the
   * requested metadata — DCR is unauthenticated, so it must never mint a
   * confidential (client_credentials-capable) client.
   */
  registerClient(metadata: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>): Promise<OAuthClientInformationFull> {
    return this.clients.registerDynamicClient({
      client_name: metadata.client_name,
      redirect_uris: metadata.redirect_uris,
      grant_types: metadata.grant_types,
      scope: metadata.scope,
    });
  }
}
