import { BadRequestException, Injectable, type PipeTransform } from '@nestjs/common';

/** For a route that hands the body on unread: without one, it would fail only after token-svc has answered. */
@Injectable()
export class ObjectBodyPipe implements PipeTransform<unknown, Record<string, unknown>> {
  transform(body: unknown): Record<string, unknown> {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('The body must be a JSON object');
    return body as Record<string, unknown>;
  }
}
