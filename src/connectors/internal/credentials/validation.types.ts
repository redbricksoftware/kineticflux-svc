import type { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';

/**
 * A credential-validation table row: the strict (non-schema-path) shape check for
 * one authType, plus the tolerant FORMAT DTO shared by the schema create/rotate
 * path and the metadata-patch fast path.
 *
 * Save-time validation is SHAPE/FORMAT-ONLY by design (CONNSAVE-SSRF — "Save
 * persists shape-valid config"). There is deliberately NO live-credential
 * (`postValidate`) or full-custom (`validate`) hook here: LIVE verification —
 * minting a probe token, opening a socket — happens only at Test-Connection
 * (`ConnectorInstanceService.testInstance` → `ConnectorRegistryService.validateAndRun`
 * → the vendor test adapter) and network egress is guarded at resolve time
 * (`resolveCredentialsEnvelope` → `CredentialSsrfGuardService`). A hook added here
 * for a schema-registered vendor would be dead-on-arrival, because
 * `validateCredsShape` returns on its schema branch before the strict arm runs;
 * omitting the capability from the type keeps that trap impossible-by-construction.
 */
export interface ValidationEntry {
  readonly authType: ConnectorAuthTypeENUM;
  /** Boilerplate arm: plainToInstance(dtoClass) → validate({whitelist, forbidNonWhitelisted}) → BadRequest `Invalid ${label} credentials`. */
  readonly dtoClass: new () => object;
  readonly label: string;
  /**
   * DTO for the tolerant FORMAT role (schema-registered create/rotate path AND
   * the metadata-patch fast path). Defaults to `dtoClass`; set `null` to opt the
   * authType out of the format role (document why — e.g. a DTO decorator the
   * schema contract can never satisfy).
   */
  readonly formatDto?: (new () => object) | null;
}

/**
 * Format-only registry row: an authType that exists only on schema-registered
 * vendors, so it has no strict (non-schema-path) arm but DOES get the tolerant
 * format DTO on the schema create/rotate path and the metadata-patch path.
 */
export interface FormatOnlyEntry {
  readonly authType: ConnectorAuthTypeENUM;
  readonly formatDto: new () => object;
}
