import { isInImpersonationContext } from '../../platform/helpers/impersonationContext.als.js';
import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { type EntityManager, IsNull, Repository } from 'typeorm';
import { randomBytes } from 'node:crypto';
import { InvalidGrantError, InvalidRequestError, InvalidTargetError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthClientKindENUM } from '@kineticflux/shared-dto/enums/oauthClient.enum';
import { OAuthPendingAuthorization } from '@kineticflux/shared-dto/oauth/oauthPendingAuthorization.entity';
import { OAuthAuthorizationCode } from '@kineticflux/shared-dto/oauth/oauthAuthorizationCode.entity';
import { OAuthConsentGrant } from '@kineticflux/shared-dto/oauth/oauthConsentGrant.entity';
import { evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';
import { RequestUser } from '../../auth/decorators/user.decorator.js';
import { sha256Hex } from '../oauth.crypto.js';
import { mayReceiveCode } from '../redirectAddress.js';
import { McpServerLookupService } from './mcpServerLookup.service.js';
import { OauthAuditService } from './oauthAudit.service.js';
import { OAUTH_EVENTS } from '../events/oauth.events.js';

/** Pending-authorization ticket lifetime — the window a user has to reach the consent page and act (spec C §6). */
const PENDING_TICKET_TTL_MS = 10 * 60 * 1000; // 10 min
/** Authorization-code lifetime — short by design; exchanged at the token endpoint almost immediately (spec C §6). */
const AUTHORIZATION_CODE_TTL_MS = 60 * 1000; // 60 s
/** The permission a user must hold in the target org to consent to an MCP client acting on their behalf. */
const CONSENT_PERMISSION = PermissionENUM.FLOW_EXECUTE;

/** 32 random bytes, base64url-encoded — the raw handle handed to the client; only its sha256 is stored. */
function newOpaqueHandle(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Builds a redirect back to the client's `redirect_uri` with `params` (and
 * `state`, when present) merged in via the URL API — correct-by-construction,
 * never string concatenation. Using `new URL(...).searchParams` both
 * URL-encodes the values (so a `code`/`state`/`error` containing reserved
 * characters can't break out of the query) AND preserves any query component
 * the registered `redirect_uri` already carries (RFC 6749 §3.1.2 permits one),
 * so `https://cb?foo=bar` yields `https://cb?foo=bar&code=…` rather than a
 * double-`?` the client can't parse.
 */
function buildRedirect(redirectUri: string, params: Record<string, string>, state: string | null): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (state) url.searchParams.set('state', state);
  return url.toString();
}

/** `new URL().host` leaves out a user name, so `https://known.example@evil.example` shows as evil.example. */
function redirectHost(uri: string): string {
  const { protocol, host } = new URL(uri);
  if (protocol === 'https:' || protocol === 'http:') return host;
  return host ? `${protocol}//${host}` : protocol;
}

/** True when every requested scope is present in the granted set (grant ⊇ requested). */
function scopesCover(granted: string[], requested: string[]): boolean {
  const grantedSet = new Set(granted);
  return requested.every((s) => grantedSet.has(s));
}

/** The consent-page projection consumed by the web consent UI (Task 14) — field names are load-bearing. */
export interface ConsentRequestView {
  /** What the client calls itself. */
  clientName: string;
  /** Where the code goes after Approve: the host, with the scheme in front when it is an app and not a web page. */
  redirectHost: string;
  /** False for a client that registered itself, so nobody has checked its name. */
  clientVerified: boolean;
  organizationName: string;
  serverName: string;
  serverSlug: string;
  scopes: string[];
  eligible: boolean;
  autoApprovable: boolean;
}

/** Injected via the `'MembershipService'` string token — mirrors McpToolDispatcher's dependency shape. */
interface MembershipServiceLike {
  isMember(userId: string, organizationId: string): Promise<boolean>;
}

/**
 * OAuth 2.1 authorization-code + consent service (spec C §6).
 *
 * Owns the three server-side artifacts of the interactive authorization_code
 * grant and their lifecycles:
 *
 * - **Pending-authorization tickets** — created when an `authorize` request
 *   passes client/PKCE validation; the opaque ticket is handed to the consent
 *   page, then CAS-consumed exactly once on approve/deny (an
 *   `UPDATE … SET consumedAt = now() WHERE … consumedAt IS NULL RETURNING *`,
 *   so a double-submit / concurrent tab loses the race → 409).
 * - **Authorization codes** — minted on approval, 60s-lived, exchanged once at
 *   the token endpoint. `consumeCode` is an atomic `DELETE … RETURNING *`, so
 *   a replayed code sees zero rows → `InvalidGrantError`. `challengeForCode`
 *   is a separate NON-consuming read used to run PKCE verification before the
 *   single-use consume.
 * - **Consent grants** — one row per (user, client, mcpServer); an unrevoked
 *   grant whose scopes cover the request makes the next authorization
 *   auto-approvable (the consent screen can be skipped).
 *
 * Every handle is stored only as its sha256; the raw is returned to the caller
 * and never persisted. Rows are looked up by their unique hash (not through
 * the org-scoping guard), but each carries `organizationId`, and every query
 * that can additionally scope by org does so.
 */
@Injectable()
export class OAuthAuthorizationService {
  constructor(
    @InjectRepository(OAuthPendingAuthorization) private readonly pending: Repository<OAuthPendingAuthorization>,
    @InjectRepository(OAuthAuthorizationCode) private readonly codes: Repository<OAuthAuthorizationCode>,
    @InjectRepository(OAuthConsentGrant) private readonly grants: Repository<OAuthConsentGrant>,
    private readonly serverLookup: McpServerLookupService,
    @Inject('MembershipService') private readonly membership: MembershipServiceLike,
    private readonly audit: OauthAuditService,
  ) {}

  /**
   * Opens a pending authorization for an `authorize` request. Resolves the
   * RFC 8707 `resource` to its virtual MCP server (unknown/disabled → 400
   * `invalid_target`), then enforces that `redirectUri` is an EXACT match of
   * one of the client's registered redirect URIs (a substring/prefix match
   * would be an open-redirect; only the port of a loopback address may differ,
   * RFC 8252 section 7.3) before persisting the 10-min ticket. Returns
   * the raw ticket; only its sha256 is stored.
   */
  async createPendingAuthorization(client: OAuthClient, p: { codeChallenge: string; redirectUri: string; scopes: string[]; resource: string; state?: string }): Promise<string> {
    const server = await this.serverLookup.resolveResource(p.resource);
    if (!server) {
      throw new InvalidTargetError(`Unknown or disabled resource: ${p.resource}`);
    }

    if (!mayReceiveCode(p.redirectUri) || !client.redirectUris.some((registered) => redirectUriMatches(p.redirectUri, registered))) {
      throw new InvalidRequestError('redirect_uri is not registered for this client');
    }

    const rawTicket = newOpaqueHandle();
    await this.pending.save({
      ticketSha256: sha256Hex(rawTicket),
      clientId: client.clientId,
      codeChallenge: p.codeChallenge,
      redirectUri: p.redirectUri,
      scopes: p.scopes,
      resource: p.resource,
      state: p.state ?? null,
      organizationId: server.organizationId,
      mcpServerId: server.mcpServerId,
      expiresAt: new Date(Date.now() + PENDING_TICKET_TTL_MS),
      consumedAt: null,
    } as Partial<OAuthPendingAuthorization>);

    return rawTicket;
  }

  /**
   * Projects a live ticket into the consent-page view. Loads the ticket by
   * hash (miss / expired / already-consumed → 404), joins the client, server,
   * and owning org for their display names, and computes:
   *  - `eligible`      — the user is an active member of the org AND holds the
   *                      consent permission there.
   *  - `autoApprovable`— an existing unrevoked consent grant for (user, client,
   *                      server) already covers the requested scopes, so the
   *                      consent screen may be skipped.
   *
   * From the primary, as in `approve`: the browser is here moments after the ticket was written.
   */
  async getConsentRequest(rawTicket: string, user: RequestUser): Promise<ConsentRequestView> {
    const ticket = await this.pending.findOne({
      where: { ticketSha256: sha256Hex(rawTicket) },
      relations: { client: true, mcpServer: { organization: true } },
    });
    if (!ticket || ticket.consumedAt != null || ticket.expiresAt.getTime() <= Date.now() || !mayReceiveCode(ticket.redirectUri)) {
      throw new NotFoundException('Authorization request not found or expired');
    }

    const eligible = await this.isEligible(user, ticket.organizationId);
    const autoApprovable = eligible && (await this.hasCoveringGrant(user.sub, ticket.clientId, ticket.mcpServerId, ticket.scopes));

    return {
      clientName: ticket.client.clientName,
      redirectHost: redirectHost(ticket.redirectUri),
      clientVerified: ticket.client.kind === OAuthClientKindENUM.CONFIDENTIAL,
      organizationName: ticket.mcpServer.organization.name,
      serverName: ticket.mcpServer.name,
      serverSlug: ticket.mcpServer.slug,
      scopes: ticket.scopes,
      eligible,
      autoApprovable,
    };
  }

  /**
   * Approves a pending authorization: re-checks eligibility (ineligible → 403,
   * even if the consent page thought otherwise), CAS-consumes the ticket
   * (already-consumed / raced / expired → 409), upserts the standing consent
   * grant, mints a 60s authorization code, and returns the client redirect
   * carrying the raw code (+ echoed `state`).
   */
  async approve(rawTicket: string, user: RequestUser): Promise<{ redirectTo: string }> {
    const ticketSha256 = sha256Hex(rawTicket);

    const ticket = await this.pending.findOne({ where: { ticketSha256 } });
    if (!ticket || ticket.expiresAt.getTime() <= Date.now() || !mayReceiveCode(ticket.redirectUri)) {
      throw new NotFoundException('Authorization request not found or expired');
    }

    if (!(await this.isEligible(user, ticket.organizationId))) {
      throw new ForbiddenException(isInImpersonationContext() ? 'An app cannot be connected while you act as another person: its access would outlive the session' : 'User is not eligible to authorize this MCP server');
    }

    // Atomic single-consume, additionally org-scoped: the loser of a concurrent
    // approve/deny (or a double-submit) sees zero rows and is rejected here.
    const consumed = await this.consumeTicket(ticketSha256, ticket.organizationId);
    if (!consumed) {
      throw new ConflictException('Authorization request already handled');
    }

    // The consent and the code together: a revocation at this moment either waits
    // for both and removes the code again, or comes first and has ended.
    const rawCode = newOpaqueHandle();
    await this.grants.manager.transaction(async (em) => {
      await this.upsertConsentGrant(em, {
        userId: user.sub,
        clientId: consumed.clientId,
        mcpServerId: consumed.mcpServerId,
        organizationId: consumed.organizationId,
        scopes: consumed.scopes,
      });
      await em.save(OAuthAuthorizationCode, {
        codeSha256: sha256Hex(rawCode),
        clientId: consumed.clientId,
        userId: user.sub,
        organizationId: consumed.organizationId,
        mcpServerId: consumed.mcpServerId,
        codeChallenge: consumed.codeChallenge,
        redirectUri: consumed.redirectUri,
        scopes: consumed.scopes,
        resource: consumed.resource,
        expiresAt: new Date(Date.now() + AUTHORIZATION_CODE_TTL_MS),
      } as Partial<OAuthAuthorizationCode>);
    });

    this.audit.record(OAUTH_EVENTS.CONSENT_GRANTED, {
      userId: user.sub,
      clientId: consumed.clientId,
      mcpServerId: consumed.mcpServerId,
      organizationId: consumed.organizationId,
      scopes: consumed.scopes,
    });

    return { redirectTo: buildRedirect(consumed.redirectUri, { code: rawCode }, consumed.state) };
  }

  /**
   * Denies a pending authorization: CAS-consumes the ticket (unknown / already
   * consumed / expired → 404) and returns the client redirect carrying
   * `error=access_denied` (+ echoed `state`). Denial requires no eligibility —
   * anyone holding the ticket may decline it.
   */
  async deny(rawTicket: string, user: RequestUser): Promise<{ redirectTo: string }> {
    const consumed = await this.consumeTicket(sha256Hex(rawTicket));
    if (!consumed || !mayReceiveCode(consumed.redirectUri)) {
      throw new NotFoundException('Authorization request not found or expired');
    }
    this.audit.record(OAUTH_EVENTS.CONSENT_DENIED, {
      userId: user.sub,
      clientId: consumed.clientId,
      mcpServerId: consumed.mcpServerId,
      organizationId: consumed.organizationId,
    });
    return { redirectTo: buildRedirect(consumed.redirectUri, { error: 'access_denied' }, consumed.state) };
  }

  /**
   * NON-consuming read of an unexpired code's PKCE `code_challenge`, scoped to
   * the presenting client. Used to run the `code_verifier` check BEFORE the
   * single-use `consumeCode`, so a failed PKCE verification does not burn the
   * code. Miss / wrong client / expired → `InvalidGrantError`.
   *
   * SVC-BUG-118: reads via the WRITER repo (not a replica) so a code minted
   * moments ago by `approve()` (also on the writer) is visible without
   * waiting for replication lag — same rationale as
   * `OAuthTokenService.peekRefreshRow`. The code's 60s TTL is short enough
   * that replica lag exceeding it, however rare, would surface as an
   * `InvalidGrantError` for a perfectly valid exchange; this is the FIRST
   * read the token endpoint performs on a freshly-issued code, right after
   * the browser's redirect round-trip, so it is also the read most exposed
   * to that lag window.
   */
  async challengeForCode(rawCode: string, clientId: string): Promise<string> {
    const row = await this.codes.findOne({ where: { codeSha256: sha256Hex(rawCode), clientId } });
    if (!row || row.expiresAt.getTime() <= Date.now()) {
      throw new InvalidGrantError('invalid authorization code');
    }
    return row.codeChallenge;
  }

  /**
   * Atomically consumes an authorization code: a single `DELETE … WHERE
   * codeSha256 AND clientId AND expiresAt > now() RETURNING *`, so a replay
   * (or concurrent double-spend) sees zero rows → `InvalidGrantError`. When
   * `redirectUri` / `resource` are supplied they must EQUAL the stored values
   * (RFC 6749 §4.1.3 / RFC 8707) — a mismatch is `InvalidGrantError`.
   */
  async consumeCode(rawCode: string, clientId: string, redirectUri?: string, resource?: string): Promise<OAuthAuthorizationCode> {
    const deleted = await this.codes
      .createQueryBuilder()
      .delete()
      .from(OAuthAuthorizationCode)
      .where('"codeSha256" = :sha AND "clientId" = :clientId AND "expiresAt" > now()', { sha: sha256Hex(rawCode), clientId })
      .returning('*')
      .execute();

    const rows = (deleted.raw as OAuthAuthorizationCode[] | undefined) ?? [];
    const row = rows[0];
    if (!row) {
      throw new InvalidGrantError('invalid authorization code');
    }

    if (redirectUri !== undefined && redirectUri !== row.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization code');
    }
    if (resource !== undefined && resource !== row.resource) {
      throw new InvalidGrantError('resource does not match the authorization code');
    }

    return row;
  }

  /**
   * Active org membership AND the consent permission in that org. Nobody while staff act as somebody: the
   * access that an app gets outlives the session, whoever's it would be (svc-1008-03).
   */
  private async isEligible(user: RequestUser, organizationId: string): Promise<boolean> {
    if (isInImpersonationContext()) return false;
    const member = await this.membership.isMember(user.sub, organizationId);
    if (!member) return false;
    return evaluateUserPermissions(user, organizationId, { requireAll: [CONSENT_PERMISSION] });
  }

  /**
   * True iff an unrevoked (user,client,server) grant already covers `requested`
   * scopes. Reads the WRITER: a replica that has not seen a revocation yet would
   * let the consent page approve by itself, right after the user said no.
   */
  private async hasCoveringGrant(userId: string, clientId: string, mcpServerId: string, requested: string[]): Promise<boolean> {
    const grant = await this.grants.findOne({ where: { userId, clientId, mcpServerId } });
    return grant != null && grant.revokedAt == null && scopesCover(grant.scopes, requested);
  }

  /**
   * The id of the consent in force for this user, client and server, or null
   * when there is none or it was revoked. The token endpoint calls it before it
   * issues anything, and AGAIN after it stored the refresh token.
   *
   * `FOR SHARE` on the writer is what closes the race with a revocation
   * (ConnectedAppsService.revoke), which takes the row first and then deletes
   * the refresh tokens. Either this read waits for the revocation and sees it,
   * or the revocation waits for this read, and its delete then finds the refresh
   * token that was just stored.
   */
  async consentInForce(p: { userId: string; clientId: string; mcpServerId: string; organizationId: string }): Promise<string | null> {
    if (!(await this.membership.isMember(p.userId, p.organizationId))) return null;
    const rows: { consentGrantId: string }[] = await this.grants.query(
      `SELECT "consentGrantId" FROM "oauth_consent_grants"
        WHERE "userId" = $1 AND "clientId" = $2 AND "mcpServerId" = $3 AND "organizationId" = $4 AND "revokedAt" IS NULL
          FOR SHARE`,
      [p.userId, p.clientId, p.mcpServerId, p.organizationId],
    );
    return rows[0]?.consentGrantId ?? null;
  }

  /** Whether the consent an access token was issued under still holds. Reads the writer: a revocation counts at once. */
  async isConsentStanding(p: { consentGrantId: string; userId: string; clientId: string; mcpServerId: string; organizationId: string }): Promise<boolean> {
    if (!(await this.membership.isMember(p.userId, p.organizationId))) return false;
    return this.grants.existsBy({ ...p, revokedAt: IsNull() });
  }

  /**
   * CAS-consumes a pending ticket: `UPDATE … SET consumedAt = now() WHERE
   * ticketSha256 AND consumedAt IS NULL AND expiresAt > now() [AND
   * organizationId] RETURNING *`. Returns the consumed row, or null when zero
   * rows matched (unknown / already consumed / expired).
   */
  private async consumeTicket(ticketSha256: string, organizationId?: string): Promise<OAuthPendingAuthorization | null> {
    const qb = this.pending
      .createQueryBuilder()
      .update(OAuthPendingAuthorization)
      .set({ consumedAt: () => 'now()' })
      .returning('*');

    if (organizationId !== undefined) {
      qb.where('"ticketSha256" = :sha AND "consumedAt" IS NULL AND "expiresAt" > now() AND "organizationId" = :org', { sha: ticketSha256, org: organizationId });
    } else {
      qb.where('"ticketSha256" = :sha AND "consumedAt" IS NULL AND "expiresAt" > now()', { sha: ticketSha256 });
    }

    const result = await qb.execute();
    const rows = (result.raw as OAuthPendingAuthorization[] | undefined) ?? [];
    return rows[0] ?? null;
  }

  /**
   * Records the consent for (user, client, server) in ONE statement, never a read
   * and then a write: two tickets approved at once must not both insert, and a
   * revocation must not slip in between.
   *
   * A consent that stands keeps its id. A revoked one is over, so the new one gets
   * an id of its own: access tokens name the consent they belong to, and the old
   * ones must stay dead. Postgres decides that on the row as it is once it holds
   * the lock, so also when it had to wait for the revocation (svc-903-04).
   */
  private async upsertConsentGrant(em: EntityManager, p: { userId: string; clientId: string; mcpServerId: string; organizationId: string; scopes: string[] }): Promise<void> {
    await em.query(
      `INSERT INTO "oauth_consent_grants" AS g ("userId", "clientId", "mcpServerId", "organizationId", "scopes", "grantedAt")
       VALUES ($1, $2, $3, $4, $5::jsonb, now())
       ON CONFLICT ("userId", "clientId", "mcpServerId") DO UPDATE
          SET "consentGrantId" = CASE WHEN g."revokedAt" IS NULL THEN g."consentGrantId" ELSE EXCLUDED."consentGrantId" END,
              "organizationId" = EXCLUDED."organizationId", "scopes" = EXCLUDED."scopes", "grantedAt" = EXCLUDED."grantedAt", "revokedAt" = NULL`,
      [p.userId, p.clientId, p.mcpServerId, p.organizationId, JSON.stringify(p.scopes)],
    );
  }
}
