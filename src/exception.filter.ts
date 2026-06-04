import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { STATUS_CODES } from 'node:http';
import { isKFError } from '@kineticflux/shared-dto/errors/kf-error';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);
  private readonly isDev = process.env.NODE_ENV !== 'production';

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    if (isKFError(exception)) {
      const where = `${request.method} ${request.originalUrl}`;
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
        message: exception.userMessage ?? exception.message,
      });
      return;
    }

    if (exception instanceof HttpException) {
      const resp = exception.getResponse();
      const where = `${request.method} ${request.originalUrl}`;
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
          message: resp,
          error: reasonPhrase,
        });
        return;
      }
      const responseBody = (resp ?? {}) as Record<string, unknown>;
      // Spread the full HttpException response so callers see fields like
      // `errors` (validator), `details`, etc — not just `message`.
      // `error: reasonPhrase` is placed BEFORE the spread so a standard Nest
      // exception's own `error: "Not Found"` (a non-sensitive standard phrase)
      // still wins over our derived phrase.
      response.status(status).json({
        statusCode: status,
        error: reasonPhrase,
        ...responseBody,
      });
      return;
    }

    if (exception instanceof Error) {
      this.logger.error(exception.stack);
    }

    response.status(status).json({
      statusCode: status,
      message: 'Internal server error',
      error: STATUS_CODES[status] ?? 'Error',
    });
  }
}
