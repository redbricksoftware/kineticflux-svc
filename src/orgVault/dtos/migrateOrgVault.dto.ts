/**
 * DTO for the org vault migration endpoint.
 *
 * The body is empty — the endpoint triggers migration for the org identified
 * by :orgId. Defined as a class so Swagger and class-validator have something
 * to bind to even though no fields exist.
 */
export class MigrateOrgVaultDTO {}
