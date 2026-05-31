import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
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
      const httpStatus = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
      const where = `${request.method} ${request.originalUrl}`;
      const line = `${httpStatus} ${where} [${exception.code}] ${exception.message}`;
      // 5xx: always log — production 500s must be visible for incident response.
      // 4xx: dev-only — these are caller-facing and noisy in production logs.
      if (httpStatus >= 500) {
        this.logger.error(line);
      } else if (this.isDev) {
        this.logger.warn(line);
      }
      response.status(httpStatus).json({
        statusCode: httpStatus,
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
      if (typeof resp === 'string') {
        response.status(status).json({
          statusCode: status,
          message: resp,
          error: exception.constructor.name,
        });
        return;
      }
      const responseBody = (resp ?? {}) as Record<string, unknown>;
      // Spread the full HttpException response so callers see fields like
      // `errors` (validator), `details`, etc — not just `message`.
      response.status(status).json({
        statusCode: status,
        error: exception.constructor.name,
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
      error: 'InternalServerError',
    });
  }
}
