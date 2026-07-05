import { SetMetadata } from '@nestjs/common';
import type { ConsentFeatureKeyENUM } from '@kineticflux/shared-dto';

export const REQUIRES_CONSENT_KEY = 'requires_consent_feature_key';
export const SKIP_CONSENT_KEY = 'skip_consent_check';

/**
 * Gates a route behind a FEATURE-scoped consent notice — the global
 * ConsentGuard (APP_GUARD in consent.module.ts) throws ConsentRequiredException
 * when the caller has not acknowledged the current version of a matching
 * ACTIVE notice. Requires the route to carry an `:orgId` path param; using it
 * on a route with no org context is a dev-time misuse (the guard throws a
 * plain Error, not a 403, so it fails loudly in tests/CI rather than silently
 * no-op'ing in prod).
 */
export const RequiresConsent = (featureKey: ConsentFeatureKeyENUM) => SetMetadata(REQUIRES_CONSENT_KEY, featureKey);

/**
 * Explicit opt-out from the global ConsentGuard, mirroring @NoPermissionCheck().
 * Use for routes that must remain reachable even while consent is pending —
 * e.g. the consent pending-list/acknowledge endpoints themselves, so a caller
 * blocked by a notice can still discover and sign it.
 */
export const SkipConsent = () => SetMetadata(SKIP_CONSENT_KEY, true);
