import { isSecretFieldType } from '@kineticflux/shared-dto/connectors/credential-classification.util';
import type { CredentialFieldType } from '@kineticflux/shared-dto/connectors/credential-schema.dto';

/**
 * svc-local wrapper for "is this credential field secret-typed?".
 *
 * True iff the schema field is one of the secret-typed primitives that
 * `splitCredsByClassification` (shared-dto) routes to Vault. Both the public
 * `ConnectorInstanceService` and the runner-facing
 * `ConnectorInstanceInternalService` import THIS — there used to be a verbatim
 * copy in each, which silently drifted (Task 1.1 / W12).
 *
 * DTO-SEC-001: this used to hardcode its own copy of the secret-type list
 * (`type==='password'||'file'||'pem'`) instead of importing shared-dto's
 * canonical `isSecretFieldType` — a second list that could (and did risk)
 * drifting from `FIELD_TYPE_CLASSIFICATION` (shared-dto
 * credential-classification.util.ts), routing a new secret field type to
 * cleartext `connector_instances.metadata` if shared-dto's list gained a
 * member and this one wasn't updated. Delegating removes the second list
 * entirely — there is now exactly one place to add a new secret field type.
 */
export function isVaultField(field: { type: CredentialFieldType } | undefined): boolean {
  if (!field) return false;
  return isSecretFieldType(field.type);
}
