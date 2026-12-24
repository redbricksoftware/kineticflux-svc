import { ForbiddenException } from '@nestjs/common';
import { SecretMadeForENUM, SecretRef } from '@kineticflux/shared-dto';
import { EntityManager } from 'typeorm';

/**
 * Names of secrets that svc makes itself. They keep these secrets apart from those
 * of people, who cannot use such a name. What a secret may be used for does not
 * follow from its name but from `madeFor` (svc-951-01).
 */

/** The credentials of a connector instance: followed by its name. */
export const INSTANCE_SECRET_REF_PREFIX = 'connector-instance:';

/** The model provider key of one person for Assist: `assist_user_configs` says whose. */
export const ASSIST_USER_KEY_PREFIX = '__assist_user_key__';

/** The model provider key of an organization for Assist. */
export const ASSIST_ORG_KEY_PREFIX = '__assist_org_key__';

/** What token-svc signs its messages to svc with. */
export const BILLING_SECRET_PREFIX = 'token-svc/';

/** Whether only svc gives secrets such a name (svc-944-02). */
export const isReservedName = (name: string): boolean => [INSTANCE_SECRET_REF_PREFIX, ASSIST_USER_KEY_PREFIX, ASSIST_ORG_KEY_PREFIX, BILLING_SECRET_PREFIX].some((prefix) => name.startsWith(prefix));

/** What reads the credentials of a connection, for that connection. */
const FOR_THE_CONNECTION = ['secret-ref-resolver', 'runner-credential-resolver', 'adp-proxy', 's3-signed-url', 'system-oauth-refresh'];

/** The part of svc that a secret was made for says who it is when it reads it (`callerContext`). Nothing else gets the value. */
const READERS: Record<SecretMadeForENUM, readonly string[]> = {
  [SecretMadeForENUM.CONNECTION]: FOR_THE_CONNECTION,
  [SecretMadeForENUM.OAUTH]: FOR_THE_CONNECTION,
  [SecretMadeForENUM.ASSIST_USER]: ['assist-user-key'],
  [SecretMadeForENUM.ASSIST_ORG]: ['assist-org-key'],
  [SecretMadeForENUM.BILLING]: ['token-svc-provisioner', 'token-webhook-guard'],
};

/** svc made this secret for something else than what it is wanted for (svc-944-05). */
export class SecretReservedException extends ForbiddenException {
  constructor() {
    super({ code: 'SECRET_RESERVED', message: 'This secret belongs to a connection, Assist or billing' });
  }
}

/**
 * Whether a flow, or a connection that a person links to it, may have this secret:
 * whoever edits those can read what they are given (svc-944-05, svc-951-01). Only
 * what a person made, also when a connection uses it.
 */
export const isForAnyUse = (secret: Pick<SecretRef, 'madeFor'>): boolean => !secret.madeFor;

/** Whether `reader` may have the value of this secret (svc-944-05). */
export const mayBeReadBy = (secret: Pick<SecretRef, 'madeFor'>, reader: string): boolean => !secret.madeFor || READERS[secret.madeFor].includes(reader);

/** Whether this text can be the id of a secret. Anything else in a secret field may be a password that was typed there. */
export const isSecretId = (text: string): boolean => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text);

/** Which of these secrets are not {@link isForAnyUse}. */
export async function notForFlows(m: Pick<EntityManager, 'query'>, organizationId: string, secretRefIds: string[]): Promise<Set<string>> {
  if (secretRefIds.length === 0) return new Set();
  const rows: Array<{ secretRefId: string }> = await m.query(`SELECT "secretRefId" FROM "secret_refs" WHERE "organizationId" = $1 AND "secretRefId" = ANY($2::uuid[]) AND "madeFor" IS NOT NULL`, [organizationId, secretRefIds]);
  return new Set(rows.map((r) => r.secretRefId));
}

/** Marks the log of a value that a person entered for a secret, not one that svc renewed. */
export const VALUE_SET_BY_PERSON = 'value-set-by-person';
