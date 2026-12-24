import { type ConnectorInstance, CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';

/**
 * On the metadata of a connection: when the vendor refused to renew its sign-in. Then `lastTestStatus`
 * is FAILED since that very moment. It tells this mark from the result of a test that a person made. (svc-1030-02)
 */
export const SIGN_IN_REFUSED_AT = 'signInRefusedAt';
/** On the metadata of a connection: when its sign-in ends for good, whatever is renewed until then. */
export const SIGN_IN_ENDS_AT = 'signInEndsAt';

/** `lastTestedAt` in the form that the metadata has. */
const TESTED_AT = `to_char("lastTestedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** The connection shows in the list that its sign-in is over, unless it has other credentials by now. */
export async function markSignInRefused(instances: Repository<ConnectorInstance>, { connectorInstanceId, organizationId, secretRefId }: Pick<ConnectorInstance, 'connectorInstanceId' | 'organizationId' | 'secretRefId'>): Promise<void> {
  const at = new Date();
  await instances.update(
    { connectorInstanceId, organizationId, secretRefId: secretRefId! },
    { lastTestStatus: CredentialTestStatusENUM.FAILED, lastTestedAt: at, metadata: () => `COALESCE("metadata", '{}'::jsonb) || '{"${SIGN_IN_REFUSED_AT}":"${at.toISOString()}"}'::jsonb` },
  );
}

/** Its sign-in was renewed. The result of a test that a person made since stays. */
export async function unmarkSignInRefused(instances: Repository<ConnectorInstance>, { connectorInstanceId, organizationId }: Pick<ConnectorInstance, 'connectorInstanceId' | 'organizationId'>): Promise<void> {
  const refusedAt = `"metadata" ->> '${SIGN_IN_REFUSED_AT}'`;
  const isOurs = `${TESTED_AT} = ${refusedAt}`;
  await instances
    .createQueryBuilder()
    .update()
    .set({
      lastTestStatus: () => `CASE WHEN ${isOurs} THEN NULL ELSE "lastTestStatus" END`,
      lastTestedAt: () => `CASE WHEN ${isOurs} THEN NULL ELSE "lastTestedAt" END`,
      metadata: () => `"metadata" - '${SIGN_IN_REFUSED_AT}'`,
    })
    .where({ connectorInstanceId, organizationId })
    .andWhere(`${refusedAt} IS NOT NULL`)
    .execute();
}
