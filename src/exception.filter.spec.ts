import { ArgumentsHost, HttpException, HttpStatus, Logger } from '@nestjs/common';
import express from 'express';
import request from 'supertest';
import { QueryFailedError } from 'typeorm';
import { KFHttpError } from '@kineticflux/shared-dto/errors/http-error';
import { HttpErrorCodeENUM } from '@kineticflux/shared-dto/enums/httpErrorCode.enum';
import { PostCommitEnqueueError } from './runs/exceptions/postCommitEnqueue.exception.js';
import { GlobalExceptionFilter } from './exception.filter.js';
import { mountBodyParsers } from './httpHardening.js';

// The error-response body the filter writes via res.json(body).
interface ErrorResponseBody {
  statusCode: number;
  code?: string;
  message?: string | string[];
  error?: string;
}

describe('GlobalExceptionFilter', () => {
  const filter = new GlobalExceptionFilter();

  function mockHost(statusFn: jest.Mock, jsonFn: jest.Mock<unknown, [ErrorResponseBody]>, setHeaderFn: jest.Mock = jest.fn()): ArgumentsHost {
    return {
      switchToHttp: () => ({
        getResponse: () => ({ status: statusFn.mockReturnThis(), json: jsonFn, setHeader: setHeaderFn }),
        getRequest: () => ({ method: 'GET', originalUrl: '/test' }),
      }),
    } as unknown as ArgumentsHost;
  }

  it('KFHttpError returns structured { statusCode, code, message }', () => {
    const statusFn = jest.fn().mockReturnThis();
    const jsonFn = jest.fn<unknown, [ErrorResponseBody]>();
    const host = mockHost(statusFn, jsonFn);
    const err = new KFHttpError(HttpErrorCodeENUM.HTTP_NOT_FOUND, 'Flow not found');

    filter.catch(err, host);

    expect(statusFn).toHaveBeenCalledWith(404);
    expect(jsonFn).toHaveBeenCalledWith({
      statusCode: 404,
      code: 'HTTP_NOT_FOUND',
      message: 'Flow not found',
    });
  });

  it('plain HttpException falls through to existing handler', () => {
    const statusFn = jest.fn().mockReturnThis();
    const jsonFn = jest.fn<unknown, [ErrorResponseBody]>();
    const host = mockHost(statusFn, jsonFn);
    const err = new HttpException('bad request', HttpStatus.BAD_REQUEST);

    filter.catch(err, host);

    expect(statusFn).toHaveBeenCalledWith(400);
    // Plain HttpException should NOT have a `code` field
    const body = jsonFn.mock.calls[0][0];
    expect(body.statusCode).toBe(400);
  });

  it("body-parser's over-limit error returns 413, not 500 (runner-001-02, svc-003-07)", async () => {
    // Through a real parser: the error is an http-errors instance, not a Nest
    // HttpException, and its shape is what the filter has to recognise.
    const app = express();
    app.use(express.json({ limit: '1kb' }));
    app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
      filter.catch(err, { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as unknown as ArgumentsHost);
    });

    const res = await request(app)
      .post('/x')
      .send({ blob: 'x'.repeat(2000) });

    expect(res.status).toBe(413);
    expect((res.body as ErrorResponseBody).error).toBe('Payload Too Large');
  });

  it('non-Error exception returns 500', () => {
    const statusFn = jest.fn().mockReturnThis();
    const jsonFn = jest.fn<unknown, [ErrorResponseBody]>();
    const host = mockHost(statusFn, jsonFn);

    filter.catch('string error', host);

    expect(statusFn).toHaveBeenCalledWith(500);
    expect(jsonFn).toHaveBeenCalledWith({
      statusCode: 500,
      message: 'Internal server error',
      error: 'Internal Server Error',
    });
  });
});

/**
 * Production-logging contract:
 *   - 5xx → always logger.error (regardless of NODE_ENV)
 *   - 4xx → logger.warn only in dev; silent in production
 *
 * These tests exercise the filter instantiated with isDev=false (production
 * simulation) by temporarily setting NODE_ENV=production before construction.
 */
describe('GlobalExceptionFilter — production logging behaviour', () => {
  let prodFilter: GlobalExceptionFilter;
  let errorSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeAll(() => {
    // Simulate production: isDev is derived from NODE_ENV at construction time.
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    prodFilter = new GlobalExceptionFilter();
    process.env.NODE_ENV = prev;
  });

  beforeEach(() => {
    // Spy on the private logger field. GlobalExceptionFilter holds a NestJS
    // Logger; reach it via a typed structural cast (no `any`).
    const filterLogger = (prodFilter as unknown as { logger: Logger }).logger;
    errorSpy = jest.spyOn(filterLogger, 'error').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(filterLogger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  function mockHost(): ArgumentsHost {
    return {
      switchToHttp: () => ({
        getResponse: () => ({ status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() }),
        getRequest: () => ({ method: 'GET', originalUrl: '/api/test' }),
      }),
    } as unknown as ArgumentsHost;
  }

  it('[prod] 500 HttpException MUST call logger.error', () => {
    const err = new HttpException('something broke', HttpStatus.INTERNAL_SERVER_ERROR);
    prodFilter.catch(err, mockHost());
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('[prod] 500 KFHttpError MUST call logger.error', () => {
    const err = new KFHttpError(HttpErrorCodeENUM.HTTP_INTERNAL, 'DB failure');
    prodFilter.catch(err, mockHost());
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('[prod] 4xx HttpException must NOT log (silent in production)', () => {
    const err = new HttpException('not found', HttpStatus.NOT_FOUND);
    prodFilter.catch(err, mockHost());
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('[prod] 4xx KFHttpError must NOT log (silent in production)', () => {
    const err = new KFHttpError(HttpErrorCodeENUM.HTTP_NOT_FOUND, 'missing');
    prodFilter.catch(err, mockHost());
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('[prod] unexpected Error logs the Error OBJECT, not the stack string as msg', () => {
    // KFLogger promotes a bare Error to its `err` field (length-capped stack,
    // Axios credential scrub). Passing exception.stack as the message would
    // land the full stack in `msg`, bypassing both.
    const err = new Error('unexpected boom');
    prodFilter.catch(err, mockHost());
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(err);
  });
});

/**
 * Message redaction (security review LOW-2 / X1-FU-MSGLEAK):
 *   - In production, internal entity UUIDs are stripped out of caller-facing
 *     error messages (replaced with `[id]`).
 *   - Validator `message` arrays / `errors` / `details` pass through untouched.
 *   - In dev, messages are left verbose.
 */
describe('GlobalExceptionFilter — message UUID redaction', () => {
  const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

  function mkFilter(env: string): GlobalExceptionFilter {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = env;
    const f = new GlobalExceptionFilter();
    process.env.NODE_ENV = prev;
    return f;
  }

  function runCatch(filter: GlobalExceptionFilter, err: unknown): ErrorResponseBody {
    const jsonFn = jest.fn<unknown, [ErrorResponseBody]>();
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status: jest.fn().mockReturnThis(), json: jsonFn }),
        getRequest: () => ({ method: 'GET', originalUrl: '/api/test' }),
      }),
    } as unknown as ArgumentsHost;
    // Silence the logger so prod 5xx logging doesn't pollute test output.
    const logger = (filter as unknown as { logger: Logger }).logger;
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    filter.catch(err, host);
    return jsonFn.mock.calls[0][0];
  }

  it('[prod] redacts a UUID embedded in a NotFoundException message', () => {
    const body = runCatch(mkFilter('production'), new HttpException(`ConnectorInstance ${UUID} not found`, HttpStatus.NOT_FOUND));
    expect(body.message).toBe('ConnectorInstance [id] not found');
    expect(body.message).not.toContain(UUID);
  });

  it('[prod] redacts a UUID in a structured HttpException message object', () => {
    const body = runCatch(mkFilter('production'), new HttpException({ message: `Flow ${UUID} is archived`, error: 'Conflict' }, HttpStatus.CONFLICT));
    expect(body.message).toBe('Flow [id] is archived');
  });

  it('[prod] redacts a UUID in a KFHttpError fallback message', () => {
    const body = runCatch(mkFilter('production'), new KFHttpError(HttpErrorCodeENUM.HTTP_NOT_FOUND, `SecretRef ${UUID} missing`));
    expect(body.message).toBe('SecretRef [id] missing');
  });

  it('[prod] leaves a validator message array untouched (no ids present)', () => {
    const body = runCatch(mkFilter('production'), new HttpException({ message: ['email must be an email', 'name should not be empty'], error: 'Bad Request' }, HttpStatus.BAD_REQUEST));
    expect(body.message).toEqual(['email must be an email', 'name should not be empty']);
  });

  it('[prod] recursively redacts a UUID nested in an errors field', () => {
    const body = runCatch(mkFilter('production'), new HttpException({ message: 'Validation failed', errors: { connectorInstanceId: `'${UUID}' not found` }, error: 'Bad Request' }, HttpStatus.BAD_REQUEST));
    const errors = (body as unknown as { errors: { connectorInstanceId: string } }).errors;
    expect(errors.connectorInstanceId).toBe("'[id]' not found");
    expect(JSON.stringify(body)).not.toContain(UUID);
  });

  it.each([
    ['FLOW_VERSION_STALE', 'updatedAt'],
    ['FLOW_LOCKED', 'lockedAt'],
  ])('[prod] keeps the time in %s (svc-996-01)', (code, field) => {
    const body = runCatch(mkFilter('production'), new HttpException({ code, message: 'no', [field]: new Date(0), nested: { at: new Date(1) } }, HttpStatus.CONFLICT));
    expect(JSON.parse(JSON.stringify(body))).toMatchObject({ [field]: '1970-01-01T00:00:00.000Z', nested: { at: '1970-01-01T00:00:00.001Z' } });
  });

  describe('ids that a client reads (svc-996-01)', () => {
    const OTHER = '9b2c1f64-0c7e-4b0e-8f52-6a3d1c9e7b10';
    const step = { nodeId: UUID, inputName: 'to' };
    // As each error is thrown. The message and `other` name an id that nobody is meant to see.
    it.each<[string, Record<string, unknown>]>([
      ['LAST_ADMINISTRATOR', { organizationIds: [UUID] }],
      ['LAST_OWNER', { organizationIds: [UUID] }],
      ['ADMINISTRATOR_NOT_LOST', { organizationIds: [UUID] }],
      ['FIRST_OWNER_NO_ACCOUNT', { organizationId: UUID }],
      ['FIRST_OWNER_HAS_STAFF_PASSWORD', { organizationId: UUID }],
      ['FIRST_OWNER_IS_STAFF', { organizationId: UUID }],
      ['FLOW_VERSION_STALE', { currentVersionId: UUID, currentVersionNumber: 3, updatedByUserId: UUID }],
      ['TEMPLATE_STALE', { currentLockVersion: 2, lastUpdatedByUserId: UUID }],
      ['DEPENDENT_FLOWS_EXIST', { dependentFlows: [{ flowId: UUID, vertexId: UUID, componentName: 'Slack', inputName: 'connection' }] }],
      ['RUN_INPUT_NOT_A_TRIGGER', { vertexIds: [UUID] }],
      ['PARTIAL_RUN_NEEDS_MASKED_OUTPUT', { vertexIds: [UUID] }],
      ['TEMPLATE_STEP_WITHOUT_POSITION', { nodeIds: [UUID] }],
      ['VERTEX_RUN_TIMEOUT', { flowRunId: UUID }],
      ['TIER_DRAFT_CHANGED', { current: { id: UUID, tierKey: 'SWIFT', revision: 4 } }],
      ['no code: a cost estimate', { missingSampleVertexIds: [UUID] }],
      ['no code: a secret that is not for flows', { invalidSecretRefIds: [UUID] }],
      ['no code: a template that is used', { referencingFlowIds: [UUID] }],
      ['HIDDEN_VALUE', { errors: [{ code: 'HIDDEN_VALUE', ...step }] }],
      [
        'no code: a graph that is not valid',
        {
          errors: [
            { code: 'MISSING_REQUIRED_INPUT', ...step },
            { code: 'INVALID_SCHEDULE', nodeId: UUID },
            { code: 'CYCLE_DETECTED', nodeIds: [UUID] },
          ],
        },
      ],
      [
        'no code: edges',
        {
          errors: [
            { code: 'UNKNOWN_INPUT_HANDLE', edgeId: `e-${UUID}`, targetNodeId: UUID },
            { code: 'UNKNOWN_OUTPUT_HANDLE', edgeId: UUID, sourceNodeId: UUID },
          ],
        },
      ],
      [
        'no code: references',
        {
          errors: [
            { code: 'TEMPLATE_UNKNOWN_NODE_REF', nodeId: UUID, referencedNodeId: UUID },
            { code: 'SECRET_REF_INACTIVE', nodeId: UUID, secretRefId: UUID },
          ],
        },
      ],
      ['destination_capability_missing', { errors: [{ type: 'destination_capability_missing', vertexId: UUID, kind: 'LOCAL_FS' }] }],
    ])('[prod] %s keeps them, and only them', (code, fields) => {
      const named = code.startsWith('no code') ? {} : { code };
      const body = runCatch(mkFilter('production'), new HttpException({ ...named, message: `about ${OTHER}`, ...fields, other: OTHER }, HttpStatus.CONFLICT));
      expect(body).toMatchObject({ ...named, message: 'about [id]', ...fields, other: '[id]' });
    });

    it('[prod] removes them from a field that is not named for this code, and from texts inside `errors`', () => {
      const body = runCatch(
        mkFilter('production'),
        new HttpException({ code: 'SOMETHING_ELSE', organizationIds: [UUID], organizationId: UUID, nodeId: UUID, errors: [`step ${UUID}`, { message: `step ${UUID}`, organizationId: UUID }] }, HttpStatus.CONFLICT),
      );
      expect(body).toMatchObject({ organizationIds: ['[id]'], organizationId: '[id]', nodeId: '[id]', errors: ['step [id]', { message: 'step [id]', organizationId: '[id]' }] });
      expect(JSON.stringify(body)).not.toContain(UUID);
    });

    it('[prod] a code that is the name of something every object has is no code of the list', () => {
      expect(runCatch(mkFilter('production'), new HttpException({ code: 'constructor', organizationId: UUID }, HttpStatus.CONFLICT))).toMatchObject({ organizationId: '[id]' });
    });
  });

  it('[dev] leaves the UUID in the message (verbose)', () => {
    const body = runCatch(mkFilter('development'), new HttpException(`ConnectorInstance ${UUID} not found`, HttpStatus.NOT_FOUND));
    expect(body.message).toContain(UUID);
  });
});

/**
 * SVC-XUX-008: staging must behave like production, not like dev. The isDev
 * gate is derived from isProductionLike() (production OR staging), so staging
 * redacts internal UUIDs and suppresses 4xx WARN logs identically to prod.
 * Under the old `NODE_ENV !== 'production'` gate, staging leaked ids and spammed
 * 4xx warnings.
 */
describe('GlobalExceptionFilter — staging behaves like production (SVC-XUX-008)', () => {
  const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

  function mkFilter(env: string): GlobalExceptionFilter {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = env;
    const f = new GlobalExceptionFilter();
    process.env.NODE_ENV = prev;
    return f;
  }

  function runCatch(filter: GlobalExceptionFilter, err: unknown): { body: ErrorResponseBody; errorSpy: jest.SpyInstance; warnSpy: jest.SpyInstance } {
    const jsonFn = jest.fn<unknown, [ErrorResponseBody]>();
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status: jest.fn().mockReturnThis(), json: jsonFn }),
        getRequest: () => ({ method: 'GET', originalUrl: '/api/test' }),
      }),
    } as unknown as ArgumentsHost;
    const logger = (filter as unknown as { logger: Logger }).logger;
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    filter.catch(err, host);
    return { body: jsonFn.mock.calls[0][0], errorSpy, warnSpy };
  }

  it('[staging] redacts a UUID in an HttpException message (like prod, unlike dev)', () => {
    const { body } = runCatch(mkFilter('staging'), new HttpException(`ConnectorInstance ${UUID} not found`, HttpStatus.NOT_FOUND));
    expect(body.message).toBe('ConnectorInstance [id] not found');
    expect(body.message).not.toContain(UUID);
  });

  it('[staging] redacts a UUID in a KFHttpError fallback message', () => {
    const { body } = runCatch(mkFilter('staging'), new KFHttpError(HttpErrorCodeENUM.HTTP_NOT_FOUND, `SecretRef ${UUID} missing`));
    expect(body.message).toBe('SecretRef [id] missing');
  });

  it('[staging] 4xx is suppressed from WARN logs (like prod)', () => {
    const { warnSpy, errorSpy } = runCatch(mkFilter('staging'), new HttpException('not found', HttpStatus.NOT_FOUND));
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('GlobalExceptionFilter — dev logging behaviour', () => {
  let devFilter: GlobalExceptionFilter;
  let errorSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeAll(() => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    devFilter = new GlobalExceptionFilter();
    process.env.NODE_ENV = prev;
  });

  beforeEach(() => {
    const filterLogger = (devFilter as unknown as { logger: Logger }).logger;
    errorSpy = jest.spyOn(filterLogger, 'error').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(filterLogger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  function mockHost(): ArgumentsHost {
    return {
      switchToHttp: () => ({
        getResponse: () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() }),
        getRequest: () => ({ method: 'GET', originalUrl: '/api/test' }),
      }),
    } as unknown as ArgumentsHost;
  }

  it('[dev] 4xx HttpException logs at warn', () => {
    const err = new HttpException('bad request', HttpStatus.BAD_REQUEST);
    devFilter.catch(err, mockHost());
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('[dev] 4xx KFHttpError logs at warn', () => {
    const err = new KFHttpError(HttpErrorCodeENUM.HTTP_NOT_FOUND, 'not found');
    devFilter.catch(err, mockHost());
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// RES-SVC-5 — infra-error taxonomy. A Postgres failover, a pool-checkout
// timeout and a null-deref all used to return the same bare 500, so no caller
// could tell "retry in 5s" from "never".
// ---------------------------------------------------------------------------
describe('GlobalExceptionFilter — infra-error taxonomy (RES-SVC-5)', () => {
  const filter = new GlobalExceptionFilter();

  function mockHost(statusFn: jest.Mock, jsonFn: jest.Mock<unknown, [ErrorResponseBody]>, setHeaderFn: jest.Mock): ArgumentsHost {
    return {
      switchToHttp: () => ({
        getResponse: () => ({ status: statusFn.mockReturnThis(), json: jsonFn, setHeader: setHeaderFn }),
        getRequest: () => ({ method: 'POST', originalUrl: '/organizations/o1/flows' }),
      }),
    } as unknown as ArgumentsHost;
  }

  function run(exception: unknown): { status: jest.Mock; json: jest.Mock<unknown, [ErrorResponseBody]>; setHeader: jest.Mock } {
    const status = jest.fn().mockReturnThis();
    const json = jest.fn<unknown, [ErrorResponseBody]>();
    const setHeader = jest.fn();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    filter.catch(exception, mockHost(status, json, setHeader));
    jest.restoreAllMocks();
    return { status, json, setHeader };
  }

  /** A pg driver error as TypeORM surfaces it: SQLSTATE on `code`. */
  function pgError(code: string, message = 'pg failure'): Error {
    return Object.assign(new Error(message), { code });
  }

  it.each([
    ['08006', 'connection_failure'],
    ['08003', 'connection_does_not_exist'],
    ['57P01', 'admin shutdown — the failover case'],
    ['53300', 'too_many_connections'],
  ])('maps SQLSTATE %s (%s) to 503 with Retry-After', (code) => {
    const { status, json, setHeader } = run(pgError(code));

    expect(status).toHaveBeenCalledWith(503);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '5');
    expect(json.mock.calls[0][0]).toMatchObject({ statusCode: 503, code: 'DB_UNAVAILABLE' });
  });

  // svc-916-01: Redis may have carried the command out, so no Retry-After: nothing may repeat a write by itself.
  it.each(['Command timed out', 'Connection is closed.'])('maps a Redis that does not answer (%s) to 503 without Retry-After', (message) => {
    const { status, json, setHeader } = run(new Error(message));
    expect(status).toHaveBeenCalledWith(503);
    expect(setHeader).not.toHaveBeenCalled();
    expect(json.mock.calls[0][0]).toMatchObject({ statusCode: 503, code: 'REDIS_UNAVAILABLE' });
  });

  it('says that the run exists when it was saved but could not be queued', () => {
    const { status, json, setHeader } = run(new PostCommitEnqueueError('run-1', new Error('queue.add timed out')));
    expect(status).toHaveBeenCalledWith(503);
    expect(setHeader).not.toHaveBeenCalled();
    expect(json.mock.calls[0][0].message).toMatch(/^The run was saved and starts by itself/);
  });

  // ?search=%00, or a NUL in a body: Postgres stores and compares no such text.
  it.each([
    ['22021', 'invalid byte sequence for encoding "UTF8": 0x00'],
    ['22P05', 'unsupported Unicode escape sequence'],
  ])('maps text that Postgres cannot hold (%s) to 400, for it is the input that is wrong (svc-911-03)', (code, message) => {
    const { status, json } = run(new QueryFailedError('SELECT 1', [], pgError(code, message)));
    expect(status).toHaveBeenCalledWith(400);
    expect(json.mock.calls[0][0]).toEqual({ statusCode: 400, error: 'Bad Request', message: 'The request contains a character that is not allowed, such as NUL.' });
  });

  // What Postgres 18 says to '"\ud800"'::jsonb, and to a value that is no uuid.
  it.each([
    [400, 'invalid input syntax for type json', 'Unicode high surrogate must not follow a high surrogate.'],
    [500, 'invalid input syntax for type uuid: "x"', undefined],
  ])('answers %i for 22P02 "%s" (svc-914-06)', (expected, message, detail) => {
    const { status } = run(new QueryFailedError('SELECT 1', [], Object.assign(pgError('22P02', message), { detail })));
    expect(status).toHaveBeenCalledWith(expected);
  });

  it('maps a TypeORM QueryFailedError carrying the SQLSTATE on driverError', () => {
    const err = Object.assign(new Error('query failed'), { driverError: { code: '08006' } });
    const { status } = run(err);
    expect(status).toHaveBeenCalledWith(503);
  });

  it("maps node-postgres' pool-checkout timeout (no SQLSTATE at all)", () => {
    const { status, setHeader } = run(new Error('timeout exceeded when trying to connect'));
    expect(status).toHaveBeenCalledWith(503);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '5');
  });

  // ── Transport-level connect failures (no SQLSTATE at all) ─────────────────
  //
  // The SQLSTATE arm only sees errors Postgres ITSELF produced. A server that
  // is stopped never answers, so the driver synthesises a Node errno error
  // instead — the commonest outage shape in production, and the one the
  // original arm missed entirely. Shapes below captured from a real `pg`
  // Client against a closed port, not invented.

  it('maps a plain ECONNREFUSED (explicit-IP host) to 503 with Retry-After', () => {
    // host=127.0.0.1 → one connect attempt → a plain Error carrying the errno.
    const { status, json, setHeader } = run(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }));

    expect(status).toHaveBeenCalledWith(503);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '5');
    expect(json.mock.calls[0][0]).toMatchObject({ statusCode: 503, code: 'DB_UNAVAILABLE' });
  });

  it('maps the dual-stack AggregateError whose own message is EMPTY', () => {
    // host=localhost resolves to ::1 AND 127.0.0.1; Node tries both, both are
    // refused, and it aggregates them. The aggregate hoists `code` but has NO
    // message — so a message-based check sees nothing and a SQLSTATE check sees
    // nothing. This exact shape was the bare-500 in the chaos run.
    const aggregate = new AggregateError([Object.assign(new Error('connect ECONNREFUSED ::1:5432'), { code: 'ECONNREFUSED' }), Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })]);
    Object.assign(aggregate, { code: 'ECONNREFUSED' });
    expect(aggregate.message).toBe('');

    const { status, json, setHeader } = run(aggregate);

    expect(status).toHaveBeenCalledWith(503);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '5');
    expect(json.mock.calls[0][0]).toMatchObject({ statusCode: 503, code: 'DB_UNAVAILABLE' });
  });

  it('maps an AggregateError that carries the errno ONLY on its inner errors', () => {
    // Defensive: not every aggregator hoists `code` onto the wrapper.
    const aggregate = new AggregateError([Object.assign(new Error('connect ETIMEDOUT 10.0.0.5:5432'), { code: 'ETIMEDOUT' })]);

    const { status } = run(aggregate);

    expect(status).toHaveBeenCalledWith(503);
  });

  it.each(['ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENOTFOUND', 'EPIPE'])('maps transport errno %s to 503', (code) => {
    const { status } = run(Object.assign(new Error(`connect ${code}`), { code }));
    expect(status).toHaveBeenCalledWith(503);
  });

  it('NEGATIVE CONTROL: 42P01 undefined_table stays 500 — a schema bug is not an outage', () => {
    // The widening must not swallow query errors. 42P01 means the SQL named a
    // table that does not exist: retrying forever will never fix it, and a 503
    // would tell every caller to do exactly that.
    const { status, json, setHeader } = run(pgError('42P01', 'relation "flow_runs" does not exist'));

    expect(status).toHaveBeenCalledWith(500);
    expect(json.mock.calls[0][0]).toMatchObject({ statusCode: 500, message: 'Internal server error' });
    expect(setHeader).not.toHaveBeenCalled();
  });

  it('NEGATIVE CONTROL: an AggregateError of ordinary application errors stays 500', () => {
    const { status } = run(new AggregateError([new TypeError('nope'), new RangeError('also nope')]));
    expect(status).toHaveBeenCalledWith(500);
  });

  it('leaves a QUERY error at 500 — only connection-class failures are retryable', () => {
    // 23505 unique_violation: the query was rejected, the database is fine.
    const { status, json } = run(pgError('23505', 'duplicate key value violates unique constraint'));
    expect(status).toHaveBeenCalledWith(500);
    expect(json.mock.calls[0][0]).toMatchObject({ statusCode: 500, message: 'Internal server error' });
  });

  it('leaves an ordinary application error at 500', () => {
    const { status, setHeader } = run(new TypeError("Cannot read properties of undefined (reading 'id')"));
    expect(status).toHaveBeenCalledWith(500);
    expect(setHeader).not.toHaveBeenCalled();
  });

  it('never overrides a typed HttpException that already chose its status', () => {
    // A NotFoundException whose message happens to mention a connection failure
    // must stay a 404 — the infra arm only classifies UNTYPED errors.
    const err = new HttpException('08006 connection_failure', HttpStatus.NOT_FOUND);
    Object.assign(err, { code: '08006' });
    const { status } = run(err);
    expect(status).toHaveBeenCalledWith(404);
  });

  it('turns a 503 exception’s retryAfterSeconds into a Retry-After header', () => {
    const err = new HttpException('VAULT_UNREACHABLE', HttpStatus.SERVICE_UNAVAILABLE);
    Object.assign(err, { retryAfterSeconds: 30 });
    const { status, setHeader } = run(err);

    expect(status).toHaveBeenCalledWith(503);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '30');
  });

  it('adds no Retry-After to a 503 that does not declare one', () => {
    const { setHeader } = run(new HttpException('VAULT_UNREACHABLE', HttpStatus.SERVICE_UNAVAILABLE));
    expect(setHeader).not.toHaveBeenCalled();
  });

  // RES-SVC-14 widened the opt-in from 503-only to 503 + 429: a rate-limit reply
  // is exactly where a client most needs to be told how long to wait, and the
  // downstream proxies now forward an upstream Retry-After instead of
  // relabelling 429 as 502.
  it('honours a declared retryAfterSeconds on a 429', () => {
    const err = new HttpException('too many requests', HttpStatus.TOO_MANY_REQUESTS);
    Object.assign(err, { retryAfterSeconds: 30 });
    const { setHeader } = run(err);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '30');
  });

  // The natural way to write one of these puts the hint on the RESPONSE BODY
  // (`new ServiceUnavailableException({ ..., retryAfterSeconds }, msg)`), which
  // the instance-only lookup could never see.
  it('reads retryAfterSeconds out of the exception RESPONSE BODY, not just the instance', () => {
    const { setHeader } = run(new HttpException({ message: 'upstream shedding load', retryAfterSeconds: 12 }, HttpStatus.SERVICE_UNAVAILABLE));
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '12');
  });

  it('adds no Retry-After to a status outside the 503/429 opt-in, even when one is declared', () => {
    const err = new HttpException('gone', HttpStatus.GONE);
    Object.assign(err, { retryAfterSeconds: 30 });
    const { setHeader } = run(err);
    expect(setHeader).not.toHaveBeenCalled();
  });

  it('adds no Retry-After to a 429 that does not declare one', () => {
    const { setHeader } = run(new HttpException('too many requests', HttpStatus.TOO_MANY_REQUESTS));
    expect(setHeader).not.toHaveBeenCalled();
  });
});

describe('GlobalExceptionFilter — a body that cannot be read (svc-062-02)', () => {
  const app = express();
  mountBodyParsers(app);
  app.post(/.*/, (_req, res) => void res.json({}));
  app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    new GlobalExceptionFilter().catch(err, { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as unknown as ArgumentsHost);
  });
  let logged: jest.SpyInstance;
  beforeEach(() => {
    logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());
  const post = (headers: Record<string, string>, body: string): request.Test =>
    request(app)
      .post('/flows')
      .set({ 'Content-Type': 'application/json', ...headers })
      .send(body);

  it.each([
    ['a charset', { 'Content-Type': 'application/json; charset=x-unknown' }],
    ['an encoding', { 'Content-Encoding': 'x-unknown' }],
  ])('answers 415 for %s that is not supported', async (_what, headers) => {
    const { body } = (await post(headers as Record<string, string>, '{}').expect(415)) as { body: unknown };
    expect(body).toMatchObject({ statusCode: 415, error: 'Unsupported Media Type' });
    expect(logged).not.toHaveBeenCalled();
  });

  it('keeps 500 for an error of our own that only carries a status', () => {
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const host = { switchToHttp: () => ({ getRequest: () => ({ method: 'GET', originalUrl: '/' }), getResponse: () => ({ status, json, setHeader: jest.fn() }) }) } as unknown as ArgumentsHost;
    new GlobalExceptionFilter().catch(Object.assign(new Error('vendor said: account 17 unknown'), { status: 404, statusCode: 404 }), host);
    expect(status).toHaveBeenCalledWith(500);
  });
});
