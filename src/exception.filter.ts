import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Response } from 'express';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    if (exception instanceof HttpException) {
      const resp = exception.getResponse();
      if (typeof resp === 'string') {
        response.status(status).json({
          statusCode: status,
          message: resp,
          error: exception.constructor.name,
        });
        return;
      }
      const body = (resp ?? {}) as Record<string, unknown>;
      // Spread the full HttpException response so callers see fields like
      // `errors` (validator), `details`, etc — not just `message`.
      response.status(status).json({
        statusCode: status,
        error: exception.constructor.name,
        ...body,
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
