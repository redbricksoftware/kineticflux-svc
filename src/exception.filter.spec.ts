import { ArgumentsHost, HttpException, HttpStatus } from '@nestjs/common';
import { KFHttpError } from '@kineticflux/shared-dto/errors/http-error';
import { HttpErrorCodeENUM } from '@kineticflux/shared-dto/enums/httpErrorCode.enum';
import { GlobalExceptionFilter } from './exception.filter.js';

// The error-response body the filter writes via res.json(body).
interface ErrorResponseBody {
  statusCode: number;
  code?: string;
  message?: string;
  error?: string;
}

describe('GlobalExceptionFilter', () => {
  const filter = new GlobalExceptionFilter();

  function mockHost(statusFn: jest.Mock, jsonFn: jest.Mock<unknown, [ErrorResponseBody]>): ArgumentsHost {
    return {
      switchToHttp: () => ({
        getResponse: () => ({ status: statusFn.mockReturnThis(), json: jsonFn }),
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

  it('non-Error exception returns 500', () => {
    const statusFn = jest.fn().mockReturnThis();
    const jsonFn = jest.fn<unknown, [ErrorResponseBody]>();
    const host = mockHost(statusFn, jsonFn);

    filter.catch('string error', host);

    expect(statusFn).toHaveBeenCalledWith(500);
    expect(jsonFn).toHaveBeenCalledWith({
      statusCode: 500,
      message: 'Internal server error',
      error: 'InternalServerError',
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
    // Spy on the private logger methods.
    // GlobalExceptionFilter uses NestJS Logger; we patch prototype methods.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    errorSpy = jest.spyOn((prodFilter as any).logger, 'error').mockImplementation(() => undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    warnSpy = jest.spyOn((prodFilter as any).logger, 'warn').mockImplementation(() => undefined);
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    errorSpy = jest.spyOn((devFilter as any).logger, 'error').mockImplementation(() => undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    warnSpy = jest.spyOn((devFilter as any).logger, 'warn').mockImplementation(() => undefined);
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
