import { ForbiddenException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

/** Names of secrets that svc makes itself. What a secret is for follows from them, so also who may change it and what may read it. */

/** The credentials of a connector instance: followed by its name. */
export const INSTANCE_SECRET_REF_PREFIX = 'connector-instance:';

/** The model provider key of one person for Assist: `assist_user_configs` says whose. */
export const ASSIST_USER_KEY_PREFIX = '__assist_user_key__';

/** The model provider key of an organization for Assist. */
export const ASSIST_ORG_KEY_PREFIX = '__assist_org_key__';

/** What token-svc signs its messages to svc with. */
export const BILLING_SECRET_PREFIX = 'token-svc/';

/** The part of svc that a secret was made for says who it is when it reads it (`callerContext`). Nothing else gets the value. */
const ONLY_READ_BY: ReadonlyArray<[prefix: string, readers: readonly string[]]> = [
  [ASSIST_USER_KEY_PREFIX, ['assist-user-key']],
  [ASSIST_ORG_KEY_PREFIX, ['assist-org-key']],
  [BILLING_SECRET_PREFIX, ['token-svc-provisioner', 'token-webhook-guard']],
];

const NOT_FOR_FLOWS = [INSTANCE_SECRET_REF_PREFIX, ...ONLY_READ_BY.map(([prefix]) => prefix)];

/** svc made this secret for something else than what it is wanted for (svc-944-05). */
export class SecretReservedException extends ForbiddenException {
  constructor() {
    super({ code: 'SECRET_RESERVED', message: 'This secret belongs to a connection, Assist or billing' });
  }
}

/** Whether only svc gives secrets such a name (svc-944-02). */
export const isReservedName = (name: string): boolean => NOT_FOR_FLOWS.some((prefix) => name.startsWith(prefix));

/** Whether `reader` may have the value of the secret with this name (svc-944-05). */
export const mayBeReadBy = (name: string, reader: string): boolean => ONLY_READ_BY.every(([prefix, readers]) => !name.startsWith(prefix) || readers.includes(reader));

/**
 * Which of these secrets a flow must not have: whoever edits a flow can read what
 * it is given (svc-944-05). Those with a reserved name, and the tokens of OAuth
 * connections, whose names say nothing. Another secret that a connection uses is
 * one that a person made, also for flows.
 */
export async function notForFlows(m: Pick<EntityManager, 'query'>, organizationId: string, secretRefIds: string[]): Promise<Set<string>> {
  if (secretRefIds.length === 0) return new Set();
  const rows: Array<{ secretRefId: string }> = await m.query(
    `SELECT s."secretRefId" FROM "secret_refs" s
     WHERE s."organizationId" = $1 AND s."secretRefId" = ANY($2::uuid[])
       AND (EXISTS (SELECT 1 FROM unnest($3::text[]) p WHERE starts_with(s."name", p))
         OR EXISTS (SELECT 1 FROM "connector_instances" c WHERE c."organizationId" = $1 AND c."secretRefId" = s."secretRefId" AND c."metadata" ? 'oauthAccountId'))`,
    [organizationId, secretRefIds, NOT_FOR_FLOWS],
  );
  return new Set(rows.map((r) => r.secretRefId));
}
