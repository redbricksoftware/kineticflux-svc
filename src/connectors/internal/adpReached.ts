import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * On every answer of the adp-request route: `no` when ADP cannot have received the call,
 * otherwise `maybe`. The runner may repeat a write only after `no`. An answer without it
 * is not from svc, but from a proxy in between, and says nothing. (svc-028-02)
 */
export const ADP_REACHED_HEADER = 'X-KF-Adp-Reached';

const ADP_REQUEST_PATH = /^\/internal\/connector-instances\/[^/]+\/adp-request\/?$/i;

/**
 * Says `no` before anything else looks at the request, so that whatever refuses it (body
 * parser, guard, validation, a database that is away) says so too. The controller changes
 * it to `maybe` once ADP may have the call. (svc-936-01)
 */
export function adpNotReachedMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (ADP_REQUEST_PATH.test(req.path)) res.setHeader(ADP_REACHED_HEADER, 'no');
    next();
  };
}
