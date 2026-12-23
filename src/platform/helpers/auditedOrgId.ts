import { isUUID } from 'class-validator';
import type { Request } from 'express';

/**
 * The organization that an audit row names: the one in the URL, or `otherwise` if the
 * route has none. Null if the URL has one that cannot exist: the column is a uuid, so
 * the row would be lost. (svc-961-02)
 */
export function auditedOrgId(req: Pick<Request, 'params'>, otherwise: string | null): string | null {
  const inUrl = req.params?.orgId;
  if (inUrl === undefined) return otherwise;
  return isUUID(inUrl) ? (inUrl as string) : null;
}
