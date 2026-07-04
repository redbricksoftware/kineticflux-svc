import type { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { CredentialSsrfGuardService } from '../../services/credentialSsrfGuard.service.js';
import type { MarketoTokenService } from '../../services/marketoToken.service.js';
import type { PaypalTokenService } from '../../services/paypalToken.service.js';
import type { SfmcTokenService } from '../../services/sfmcToken.service.js';
import type { PaylocityTokenService } from '../../services/paylocityToken.service.js';
import type { CventTokenService } from '../../services/cventToken.service.js';
import type { CoupaTokenService } from '../../services/coupaToken.service.js';

/**
 * Collaborators available to a validation-table entry's `postValidate` / `validate`
 * hook. Property names are IDENTICAL to CredentialValidationService's constructor
 * properties so moved arm bodies only substitute `this.<x>` → `ctx.deps.<x>`.
 *
 * `paypalToken` is present because the PAYPAL_OAUTH2 arm mints a test token —
 * it is NOT in the materialiser `MaterialiserDeps` counterpart's usage here but
 * the validation-side PayPal hook needs it.
 */
export interface ValidationDeps {
  readonly ssrfGuard: CredentialSsrfGuardService;
  readonly marketoToken: MarketoTokenService;
  readonly paypalToken: PaypalTokenService;
  readonly sfmcToken: SfmcTokenService;
  readonly paylocityToken: PaylocityTokenService;
  readonly cventToken: CventTokenService;
  readonly coupaToken: CoupaTokenService;
}

export interface ValidateContext {
  readonly credsJson: Record<string, unknown>;
  readonly deps: ValidationDeps;
}

export type ValidationEntry = { readonly authType: ConnectorAuthTypeENUM } & (
  | {
      /** Boilerplate arm: plainToInstance(dtoClass) → validate({whitelist, forbidNonWhitelisted}) → BadRequest `Invalid ${label} credentials`. */
      readonly dtoClass: new () => object;
      readonly label: string;
      /** Runs AFTER the DTO validation passes, receiving the validated instance. */
      readonly postValidate?: (dto: object, ctx: ValidateContext) => Promise<void>;
      /**
       * DTO for the tolerant FORMAT role (schema-registered create/rotate path AND
       * the metadata-patch fast path). Defaults to `dtoClass`; set `null` to opt the
       * authType out of the format role (document why — e.g. a DTO decorator the
       * schema contract can never satisfy).
       */
      readonly formatDto?: (new () => object) | null;
    }
  | {
      /** Full-custom arm moved verbatim (for arms whose body deviates from the boilerplate). */
      readonly validate: (ctx: ValidateContext) => Promise<void>;
      /** DTO for the tolerant FORMAT role. Custom arms have no dtoClass, so there is no default: omit/null = no format check. */
      readonly formatDto?: (new () => object) | null;
    }
);

/**
 * Format-only registry row: an authType that exists only on schema-registered
 * vendors, so it has no strict (non-schema-path) arm but DOES get the tolerant
 * format DTO on the schema create/rotate path and the metadata-patch path.
 */
export interface FormatOnlyEntry {
  readonly authType: ConnectorAuthTypeENUM;
  readonly formatDto: new () => object;
}
