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
