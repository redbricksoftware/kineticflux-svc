// Re-exported so callers within this feature module import from a local,
// module-owned path (matching the rest of svc's `<feature>/dto/` convention)
// while keeping validation/decorator ownership in shared-dto (single source
// of truth, consumed by both svc and any future non-Nest caller).
export { UpdateTierOrgConfigDTO } from '@kineticflux/shared-dto';
