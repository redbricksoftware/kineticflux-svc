import { ArgumentsHost, BadRequestException, Catch, ExceptionFilter, HttpException, HttpStatus, Logger, PayloadTooLargeException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { STATUS_CODES } from 'node:http';
import { QueryFailedError } from 'typeorm';
import { isKFError } from '@kineticflux/shared-dto/errors/kf-error';
import { isProductionLike } from '@kineticflux/shared-dto/env/isProductionLike';
import { PostCommitEnqueueError } from './runs/exceptions/postCommitEnqueue.exception.js';
import { idsForClient } from './shared/errors/idsForClients.js';
import { DB_UNAVAILABLE_CODE, DB_UNAVAILABLE_RETRY_AFTER_SECONDS, isDbUnavailableError, isRedisUnavailableError, REDIS_UNAVAILABLE_CODE, REDIS_UNAVAILABLE_MESSAGE, retryAfterSecondsOf, sqlState } from './shared/errors/infraUnavailable.js';

// Widened to `number` so it can be compared against `HttpException.getStatus()`,
// which is a plain number and not the enum type.
const SERVICE_UNAVAILABLE: number = HttpStatus.SERVICE_UNAVAILABLE;
const TOO_MANY_REQUESTS: number = HttpStatus.TOO_MANY_REQUESTS;

const NONE: ReadonlySet<string> = new Set();

function isBodyTooLarge(err: unknown): boolean {
  return err instanceof Error && (err as { type?: unknown }).type === 'entity.too.large';
}

/**
 * What body-parser says of a body it cannot read, such as an unknown charset (svc-062-02). Its errors
 * say with `expose` that the client may see them; the status of any other error is not about our client.
 */
function bodyRefusal(err: unknown): HttpException | null {
  if (!(err instanceof Error)) return null;
  const { status, expose, type } = err as { status?: unknown; expose?: unknown; type?: unknown };
  if (expose !== true || typeof type !== 'string' || typeof status !== 'number' || status < 400 || status >= 500) return null;
  return new HttpException(HttpException.createBody(err.message, STATUS_CODES[status] ?? 'Error', status), status);
}

/**
 * Text that Postgres refuses to hold or compare: a NUL (`?search=%00`), as text
 * (22021) or in JSON (22P05), and half of a surrogate pair in JSON (22P02, a code
 * that has other causes too). `@IsEmail` throws a URIError for the last one.
 * It fails the same way every time, so not a 500.
 */
function isTextNotStorable(err: unknown): boolean {
  if ((err as Error | undefined)?.name === 'URIError') return true;
  if (!(err instanceof QueryFailedError)) return false;
  const { detail } = err.driverError as { detail?: unknown };
  return ['22021', '22P05'].includes(sqlState(err) ?? '') || (sqlState(err) === '22P02' && typeof detail === 'string' && /surrogate/.test(detail));
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);
  // SVC-XUX-008: gate on isProductionLike() (production OR staging) rather than
  // a raw NODE_ENV !== 'production' check, so staging redacts internal UUIDs and
  // suppresses 4xx WARN spam identically to production. Under the old check
  // staging behaved like dev and leaked ids into caller-facing error bodies.
  // Matches main.ts / authStartupAssertions, which gate on the same helper.
  private readonly isDev = !isProductionLike();

  // UUID v1–v8 anywhere in a string — the internal-identifier shape that leaked
  // into authenticated 404/409 bodies (e.g. "ConnectorInstance <uuid> not
  // found"). Global flag so every occurrence in a message is redacted.
  private static readonly INTERNAL_ID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

  /**
   * Production-only: recursively strip internal entity UUIDs out of any string
   * leaf of a caller-facing error body so authenticated responses don't disclose
   * internal identifiers (OWASP A05 minimal disclosure — security review LOW-2).
   * Walks scalar messages AND nested `errors` / `details` / validator-array
   * leaves so a UUID can't slip through in a structured field. Returns a fresh
   * value (never mutates the exception's own response). Dev keeps everything raw
   * for debuggability.
   *
   * `shown`: the fields that name an id to the client on purpose ({@link idsForClient}).
   *
   * BACKSTOP, NOT A LICENSE (svc-auth-rbac-14): this only scrubs canonical UUID
   * shapes. It does NOT scrub integer PKs, slugs, email addresses, or vault
   * paths. Services MUST construct deliberate KFError / userMessage bodies and
   * never interpolate raw internal identifiers into error messages — do not rely
   * on this function as a substitute.
   */
  private redact<T>(value: T, shown: ReadonlySet<string> = NONE, field = ''): T {
    if (this.isDev || (typeof value === 'string' && shown.has(field))) return value;
    if (typeof value === 'string') {
      return value.replace(GlobalExceptionFilter.INTERNAL_ID_RE, '[id]') as T;
    }
    if (Array.isArray(value)) {
      return (value as unknown[]).map((v) => this.redact(v, shown, field)) as T;
    }
    // A Date has no fields of its own: it is what JSON makes of it.
    if (typeof (value as { toJSON?: unknown } | null | undefined)?.toJSON === 'function') return this.redact((value as unknown as { toJSON(): T }).toJSON(), shown, field);
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.redact(v, shown, field === '' ? k : `${field}.${k}`);
      }
      return out as T;
    }
    return value;
  }

  catch(thrown: unknown, host: ArgumentsHost): void {
    // body-parser rejects an over-limit body with its own error type, before any
    // controller runs. As an unknown error it became a 500, which clients retry
    // with the same body; a 413 tells them to send less. (runner-001-02, svc-003-07)
    const exception = isBodyTooLarge(thrown)
      ? new PayloadTooLargeException('Request body is too large.')
      : isTextNotStorable(thrown)
        ? new BadRequestException('The request contains a character that is not allowed, such as NUL.')
        : (bodyRefusal(thrown) ?? thrown);
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const where = `${request.method} ${request.originalUrl}`;

    // Infra arm (RES-SVC-5). A Postgres failover, a pool-checkout timeout and a
    // null-deref were all indistinguishable 500s, so no caller could tell "retry
    // in 5s" from "never". Runs first, and only for errors that have not already
    // chosen their own status — a typed HttpException/KFError still wins.
    if (!(exception instanceof HttpException) && !isKFError(exception) && isDbUnavailableError(exception)) {
      this.logger.error(`${SERVICE_UNAVAILABLE} ${where} [${DB_UNAVAILABLE_CODE}] ${(exception as Error).message}`);
      response.setHeader('Retry-After', String(DB_UNAVAILABLE_RETRY_AFTER_SECONDS));
      response.status(SERVICE_UNAVAILABLE).json({
        statusCode: SERVICE_UNAVAILABLE,
        code: DB_UNAVAILABLE_CODE,
        message: 'A required datastore is temporarily unavailable. Retry shortly.',
        error: STATUS_CODES[SERVICE_UNAVAILABLE] ?? 'Service Unavailable',
      });
      return;
    }

    // Without Retry-After: whether Redis, or the work before it, was done is unknown,
    // so nothing may send a write again by itself (svc-916-01).
    const runWaits = exception instanceof PostCommitEnqueueError;
    if (runWaits || (!(exception instanceof HttpException) && !isKFError(exception) && isRedisUnavailableError(exception))) {
      this.logger.error(`${SERVICE_UNAVAILABLE} ${where} [${REDIS_UNAVAILABLE_CODE}] ${exception.message}`);
      response.status(SERVICE_UNAVAILABLE).json({
        statusCode: SERVICE_UNAVAILABLE,
        code: REDIS_UNAVAILABLE_CODE,
        message: runWaits ? 'The run was saved and starts by itself in a few minutes, when the queue works again. Do not start it a second time.' : REDIS_UNAVAILABLE_MESSAGE,
        error: STATUS_CODES[SERVICE_UNAVAILABLE] ?? 'Service Unavailable',
      });
      return;
    }

    // Any 503 or 429 may carry its own retry hint by exposing
    // `retryAfterSeconds`; honoured here so a new one never has to touch the
    // response object.
    //
    // RES-SVC-14 widened this twice. 429 joined 503 because a rate-limit reply
    // is exactly the case where a client most needs to be told how long to wait,
    // and the downstream proxies now forward an upstream Retry-After rather than
    // relabelling 429 as 502. And the hint is read from the exception's RESPONSE
    // BODY as well as the instance: `new ServiceUnavailableException({ ...,
    // retryAfterSeconds }, msg)` is the natural way to write one, and it puts
    // the field on the body, where the instance-only lookup could never see it.
    if (status === SERVICE_UNAVAILABLE || status === TOO_MANY_REQUESTS) {
      const retryAfter = retryAfterSecondsOf(exception) ?? (exception instanceof HttpException ? retryAfterSecondsOf(exception.getResponse()) : undefined);
      if (retryAfter !== undefined) response.setHeader('Retry-After', String(retryAfter));
    }

    if (isKFError(exception)) {
      const line = `${status} ${where} [${exception.code}] ${exception.message}`;
      // 5xx: always log — production 500s must be visible for incident response.
      // 4xx: dev-only — these are caller-facing and noisy in production logs.
      if (status >= 500) {
        this.logger.error(line);
      } else if (this.isDev) {
        this.logger.warn(line);
      }
      response.status(status).json({
        statusCode: status,
        code: exception.code,
        message: this.redact(exception.userMessage ?? exception.message),
      });
      return;
    }

    if (exception instanceof HttpException) {
      const resp = exception.getResponse();
      const body = typeof resp === 'string' ? resp : JSON.stringify(resp);
      const line = `${status} ${where} ${body}`;
      // 5xx: always log — production 500s must be visible for incident response.
      // 4xx: dev-only — these are caller-facing and noisy in production logs.
      if (status >= 500) {
        this.logger.error(line);
      } else if (this.isDev) {
        this.logger.warn(line);
      }
      const reasonPhrase = STATUS_CODES[status] ?? 'Error';
      if (typeof resp === 'string') {
        response.status(status).json({
          statusCode: status,
          message: this.redact(resp),
          error: reasonPhrase,
        });
        return;
      }
      // Redact UUIDs from every string leaf of the body (prod) before spreading,
      // so `errors` / `details` / validator-array messages can't leak an id.
      const responseBody = this.redact((resp ?? {}) as Record<string, unknown>, idsForClient(resp ?? {}));
      // Spread the full HttpException response so callers see fields like
      // `errors` (validator), `details`, etc — not just `message`.
      // `error: reasonPhrase` is placed BEFORE the spread so the spread's own
      // `error` field (e.g. Nest's standard "Not Found") takes precedence over
      // our derived phrase.
      response.status(status).json({
        statusCode: status,
        error: reasonPhrase,
        ...responseBody,
      });
      return;
    }

    if (exception instanceof Error) {
      // Pass the Error itself, not exception.stack as the message: KFLogger
      // promotes a bare Error to the `err` field, where the stack is length-
      // capped and Axios diagnostics are credential-scrubbed. A raw stack
      // string as the msg would bypass both.
      this.logger.error(exception);
    }

    // Both `message` ('Internal server error') and `error` (the status reason
    // phrase) are intentionally present on the 500 body (svc-auth-rbac-11) — a
    // minor redundancy. The load-bearing invariant is that the stack trace is
    // LOGGED ONLY (above), never returned to the client.
    response.status(status).json({
      statusCode: status,
      message: 'Internal server error',
      error: STATUS_CODES[status] ?? 'Error',
    });
  }
}
