import { IsIn, IsOptional, IsString, Matches } from 'class-validator';

/**
 * Request body for `POST /internal/connector-instances/:id/adp-request`.
 *
 * The runner sends a "request spec" and svc performs the mTLS+OAuth call to
 * ADP on the runner's behalf. cert/key/clientSecret never leave svc.
 *
 * Security contract:
 *  - `method` is an explicit allowlist — no arbitrary verbs.
 *  - `path` must start with `/` and match a safe charset. `..`, `%2e`, `%2f`
 *    are additionally rejected by the service before egress (belt-and-suspenders
 *    on top of the regex — the regex alone won't catch e.g. `%2E`).
 *  - `query` is OPTIONAL and validated for safe chars; svc appends it verbatim
 *    (preserves ADP's OData `$select`/`$filter` syntax — do NOT re-encode).
 *  - `body` is OPTIONAL pass-through for write methods.
 *
 * The host is FIXED by svc to `https://api.adp.com` — never taken from this DTO.
 *
 * Spec: meta/todo_and_plans/_archive/2026-06-02-adp-mtls-egress-proxy.md
 */
export class AdpProxyRequestDTO {
  /**
   * HTTP method for the ADP resource call.
   * Restricted to a strict allowlist — no arbitrary verbs.
   */
  @IsIn(['GET', 'POST', 'PATCH', 'PUT', 'DELETE'])
  method!: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

  /**
   * ADP API path starting with `/`, in `/segment/segment` form.
   * Safe charset only: letters, digits, `-`, `_`, `.` per segment. Consecutive
   * slashes (`//`) are rejected by the regex (and again in the service);
   * `..`, `%2e`, `%2f` (case-insensitive) are additionally rejected by the
   * service before egress.
   */
  @IsString()
  @Matches(/^\/[A-Za-z0-9\-_.]+(?:\/[A-Za-z0-9\-_.]+)*$/, {
    message: 'path must be of the form /segment/segment (letters, digits, -, _, . per segment; no //)',
  })
  path!: string;

  /**
   * Raw query string WITHOUT a leading `?`, exactly as the runner's
   * `buildQueryString` produced it. Preserves ADP's OData `$select`/`$filter`
   * syntax. svc appends it verbatim as `?<query>`.
   *
   * Validated for safe charset: no spaces, no `#`, no `<>`, no control chars.
   */
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9$\-_.+!*'(),;:@&=\/%~]*$/, {
    message: 'query contains invalid characters (spaces, #, <>, or control chars are not allowed)',
  })
  query?: string;

  /**
   * JSON request body for write methods (POST/PATCH/PUT).
   * Forwarded as-is to ADP. Unused for GET/DELETE.
   */
  @IsOptional()
  body?: unknown;
}
