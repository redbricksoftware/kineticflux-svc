import { PermissionENUM } from '@kineticflux/shared-dto';

/**
 * Per-org cryptographic-authority permissions that platform-level roles
 * (PLATFORM_ADMIN, SUPER_ADMIN) must never wield over an org. This is the
 * SINGLE SOURCE OF TRUTH for two enforcement points that MUST agree — a
 * mismatch reopens the ST-RBAC-5 P1 (super-admin vault-isolation bypass):
 *
 *   1. `rbacSeed.service.ts` — filters these OUT of the SUPER_ADMIN grant
 *      table (so the DB never grants them to platform roles).
 *   2. `permission-evaluator.ts` — denies the `SUPER_ADMIN_SUPER_ADMIN`
 *      wildcard short-circuit when a route REQUIRES one of these, so the
 *      grant-table exclusion is actually enforced at runtime (the seed
 *      exclusion alone was runtime-ineffective — the wildcard returned true
 *      before the per-permission check).
 *
 * Adding a new vault/crypto permission here automatically hardens BOTH the
 * seed and the runtime guard. See
 * `docs/superpowers/specs/2026-05-08-vault-per-org-cryptographic-isolation-design.md` §11.4.
 *
 * Kept dependency-light (only `PermissionENUM` from shared-dto) so the pure
 * `permission-evaluator` can import it without pulling in NestJS/TypeORM.
 */
export const PLATFORM_EXCLUDED_PERMISSIONS: ReadonlySet<PermissionENUM> = new Set([PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS]);
