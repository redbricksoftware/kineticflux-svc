import { HttpStatus, Inject, UseInterceptors } from '@nestjs/common';
import type { Response } from 'express';
import { getCspNonce } from '../../httpHardening.js';
import { ConnectorInstanceService } from '../services/connectorInstance.service.js';
import { SignInAgainRefusedException } from '../services/signInAgainRefused.exception.js';
import { clearBrowserBinding, isStartedByThisBrowser, OauthBrowserBindingInterceptor } from './oauthBrowserBinding.js';
import type { OauthStartDTO } from './oauthStart.dto.js';
import { buildOauthCloseHtml, sanitizeOauthError } from './oauthTargetOrigin.js';

/**
 * Result of a vendor OAuth callback's service round-trip: the new connector
 * instance id, plus any vendor-specific extras (Slack `workspaceName`, Shopify
 * `shop`, Google `accountEmail`, …) to merge into the success postMessage.
 */
export type OauthCallbackResult = { connectorInstanceId: string } & Record<string, unknown>;

/**
 * Abstract base shared by every connector OAuth controller
 * (`<vendor>Oauth.controller.ts`).
 *
 * Each connector exposes the same uniform trio of endpoints:
 *   - `GET  …/oauth/status`   → `{ configured }` deployment-config probe
 *   - `POST …/oauth/start`    → `{ authorizeUrl }`
 *   - `GET  connectors/<vendor>/oauth/callback` → the close-page HTML
 *
 * The route decorators, `@RequirePermissions`, `@Throttle`, `@Public`, DTO
 * types and start-signature must stay ON the concrete subclass (NestJS reads
 * route/guard/throttle metadata from the concrete handler, and the start/
 * callback signatures vary per vendor — body DTOs, query params, async PKCE).
 * So this base does NOT declare decorated routes. Instead it centralizes the
 * two pieces every controller had copy-pasted verbatim:
 *
 *   1. {@link statusResponse} — the `{ configured }` shape.
 *   2. {@link renderOauthCallback} — the ENTIRE callback body: the
 *      missing-`code`/`state` 400 guard, the success/failure branch, the
 *      `sanitizeOauthError` translation, and the XSS-safe
 *      {@link buildOauthCloseHtml} render. The subclass supplies only the
 *      vendor `messageType`, a page `title`, and a `run` closure that performs
 *      the service call and returns `{ connectorInstanceId, ...extras }`.
 *
 * This is the controller analogue of how the service base
 * (`AuthCodeOauthBaseService`) factored out the duplicated state plumbing.
 */
@UseInterceptors(OauthBrowserBindingInterceptor)
export abstract class BaseOauthController {
  @Inject(ConnectorInstanceService)
  private readonly connections!: ConnectorInstanceService;

  /**
   * The connection that this sign-in is to renew, if /start names one (svc-1037-01). From here on only the
   * signed state carries it; `reissueOAuthSecretAndUpsertInstance` looks again when the user is back.
   */
  protected async connectionToRenew(organizationId: string, vendor: string, body: OauthStartDTO | undefined): Promise<string | undefined> {
    // In small letters, as the database gives them to compare.
    const connectorInstanceId = body?.connectorInstanceId?.toLowerCase();
    if (!connectorInstanceId) return undefined;
    await this.connections.assertSignInCanRenew(organizationId, connectorInstanceId, vendor);
    return connectorInstanceId;
  }

  /** Uniform deployment-config probe response shape. */
  protected statusResponse(configured: boolean): { configured: boolean } {
    return { configured };
  }

  /**
   * Run a connector OAuth callback and write the close-page HTML to `res`,
   * behaviorally identical to every controller's prior inline copy:
   *
   *  - missing `code` OR `state` → HTTP 400 + a `{ ok: false }` close page
   *    ("Missing code or state.").
   *  - a browser that did not start this flow → HTTP 200 + a `{ ok: false }`
   *    close page, before the state is spent or the code exchanged (svc-038-01).
   *  - success → HTTP 200 + a `{ ok: true, instanceId, ...extras }` close page.
   *  - thrown error → HTTP 200 + a `{ ok: false, message }` close page, where
   *    `message` is produced by {@link sanitizeOauthError} (only OUR
   *    `HttpException` messages surface; everything else → "OAuth failed.").
   *
   * The `run` closure owns the vendor-specific service call. Returning the
   * result here (rather than rendering inside it) keeps the try/catch + render
   * in one audited place. `extraFields` lets a vendor that needs a non-default
   * extra mapping (rare) override the spread.
   *
   * @param res          The Express response (controller used `@Res()`).
   * @param messageType  postMessage `type` discriminator (e.g. `'slack-oauth'`).
   * @param title        Human page title/copy (e.g. `'Slack'`).
   * @param code         OAuth `code` query param (may be undefined).
   * @param state        OAuth `state` query param (may be undefined).
   * @param run          Performs the service call; receives the now-guaranteed
   *                     non-empty `code`/`state` (the missing-param 400 is
   *                     handled here, so the closure never sees `undefined`),
   *                     and returns the instance id + any vendor extras to
   *                     merge into the success payload.
   */
  protected async renderOauthCallback(res: Response, messageType: string, title: string, code: string | undefined, state: string | undefined, run: (code: string, state: string) => Promise<OauthCallbackResult>): Promise<void> {
    // SVC-XUX-001: the close page's inline <script> only executes under the
    // per-route nonce-relaxed CSP oauthCallbackCspMiddleware set for this
    // exact request — see getCspNonce's doc for what a missing nonce means.
    const nonce = getCspNonce(res);
    if (!code || !state) {
      res
        .status(HttpStatus.BAD_REQUEST)
        .type('text/html')
        .send(buildOauthCloseHtml(messageType, { ok: false, message: 'Missing code or state.' }, undefined, title, nonce));
      return;
    }
    // res.req rather than a parameter, so that no vendor controller can forget it.
    if (!isStartedByThisBrowser(res.req, state)) {
      const message = 'This connection was not started in this browser, or it took too long. Start it again and finish it in the same browser.';
      res
        .status(HttpStatus.OK)
        .type('text/html')
        .send(buildOauthCloseHtml(messageType, { ok: false, message }, undefined, title, nonce));
      return;
    }
    clearBrowserBinding(res.req, res, state);
    try {
      const { connectorInstanceId, ...extras } = await run(code, state);
      res
        .status(HttpStatus.OK)
        .type('text/html')
        .send(buildOauthCloseHtml(messageType, { ok: true, instanceId: connectorInstanceId }, extras, title, nonce));
    } catch (err: unknown) {
      const refusal = err instanceof SignInAgainRefusedException ? { code: err.code, ...err.of } : {};
      res
        .status(HttpStatus.OK)
        .type('text/html')
        .send(buildOauthCloseHtml(messageType, { ok: false, message: sanitizeOauthError(err), ...refusal }, undefined, title, nonce));
    }
  }
}
