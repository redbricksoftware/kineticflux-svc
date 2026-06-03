/**
 * svc-local single source of truth for "is this credential field secret-typed?".
 *
 * True iff the schema field is one of the secret-typed primitives that
 * `splitCredsByClassification` (shared-dto) routes to Vault. Both the public
 * `ConnectorInstanceService` and the runner-facing
 * `ConnectorInstanceInternalService` import THIS — there used to be a verbatim
 * copy in each, which silently drifted (Task 1.1 / W12).
 *
 * Must stay in sync with `shared-dto/src/connectors/credential-classification.util.ts`
 * — when a new secret-bearing field type is added there, add it here too. (We
 * deliberately keep this svc-local rather than re-exporting the shared-dto
 * classifier: the shared-dto export surface change is deferred to a later wave.)
 */
export function isVaultField(field: { type: string } | undefined): boolean {
  if (!field) return false;
  return field.type === 'password' || field.type === 'file' || field.type === 'pem';
}
