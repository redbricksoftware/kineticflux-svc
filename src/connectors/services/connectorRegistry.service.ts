import { BadRequestException, Injectable, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import type { CredentialSchemaDTO, CredentialTestResponseDTO } from '@kineticflux/shared-dto';
import { CATALOG_CREDENTIAL_SCHEMAS } from '../../catalog/catalog.js';
import { kafkaUsesTls } from '../utils/kafkaTls.js';
import { matchesRequiredWhen } from '../utils/credsRemoval.util.js';
import { CredentialSsrfGuardService } from './credentialSsrfGuard.service.js';
import { ProbeClientService } from './probeClient.service.js';

export interface ConnectorRegistrationView {
  readonly schema: CredentialSchemaDTO;
}

/**
 * Central registry of connector credential schemas and the credential-test
 * chokepoint. All 192 credential schemas come from the committed
 * `catalog.v1.json`; all 190 live connection-test adapters execute remotely in
 * the runner image's `probe` mode via {@link ProbeClientService} (no vendor
 * SDKs or `@kineticflux/runner/credentials*` imports live in `svc`).
 */
@Injectable()
export class ConnectorRegistryService {
  private readonly schemas: ReadonlyMap<string, CredentialSchemaDTO> = CATALOG_CREDENTIAL_SCHEMAS;

  /**
   * `CredentialSsrfGuardService` and `ProbeClientService` are injected — not
   * optional — because `validateAndRun` is the credential-test chokepoint:
   * shape gate -> SSRF guard -> signed HTTP probe call.
   */
  constructor(
    private readonly ssrfGuard: CredentialSsrfGuardService,
    private readonly probeClient: ProbeClientService,
  ) {}

  entries(): IterableIterator<[string, ConnectorRegistrationView]> {
    const views = [...this.schemas.entries()].map(([vendor, schema]): [string, ConnectorRegistrationView] => [vendor, { schema }]);
    return views[Symbol.iterator]();
  }

  vendors(): string[] {
    return [...this.schemas.keys()];
  }

  /**
   * Strict schema lookup. Throws `NotFoundException` when the vendor has no
   * registration. Use this on caller paths where a missing vendor is a 404
   * (canvas auth modal, controller routes).
   */
  getSchema(vendor: string): CredentialSchemaDTO {
    const schema = this.schemas.get(vendor);
    if (!schema) {
      throw new NotFoundException(`No credential schema registered for vendor "${vendor}".`);
    }
    return schema;
  }

  /**
   * Soft schema lookup. Returns the schema or `null` when the vendor has no
   * registration. Used by the split/classification code in
   * `connectorInstance.service` to branch between the schema-driven path
   * (preferred when available) and the legacy auth-type-keyed split.
   *
   * Collapses what used to be `vendors().includes(vendor) ? forVendor(vendor) : null`
   * into a single Map lookup.
   */
  tryGetSchema(vendor: string): CredentialSchemaDTO | null {
    return this.schemas.get(vendor) ?? null;
  }

  /**
   * Public credential-test entrypoint — runs the shape gate, then the
   * schema-driven SSRF guard, then sends the test to the runner's `probe` mode. Combining
   * the gates into one call eliminates the validate-then-guard-then-run dance at
   * every caller (HTTP controller + assist tool) and guarantees the order is
   * never inverted.
   *
   * CONNREG-1-1: the SSRF dispatch used to be the CALLER's job, and only
   * `credentialTest.controller.ts` did it — `src/assist/tools/mutation/
   * test-credentials.tool.ts` called straight through, so any vendor whose only
   * svc-side gate is `CredentialSsrfGuardService`'s switch (i.e. every vendor
   * without a `withSsrfGate` adapter below) was dialable ungated from svc's
   * internet-facing process via Assist. Folding the dispatch in here makes the
   * "one chokepoint" claim structurally true instead of a convention: running an
   * adapter is reachable ONLY through this method. The controller's own call was
   * REMOVED rather than left as a redundant no-op — the guard resolves DNS, so a
   * second identical dispatch is a second DNS round-trip per test and leaves a
   * reader unable to tell which layer is load-bearing.
   *
   * `ConnectorInstanceService.testInstance` keeps its own explicit dispatch on
   * purpose: it guards the vault-MERGED credsJson before the shape gate runs, so
   * a merged payload that is both SSRF-blocked and shape-invalid still reports
   * the blocked host (the precedence its specs pin). This call is idempotent
   * with that one.
   *
   * Order — shape gate FIRST: it is local and allocation-cheap, whereas the
   * guard issues DNS queries, so a malformed payload is rejected without any
   * network I/O. It also means the guard only ever reads keys that are declared
   * in the vendor's schema and carry the schema's primitive kind. Both gates
   * precede every adapter dispatch, which is the property that matters.
   *
   * Throws:
   *   - `NotFoundException` for an unregistered vendor (distinguished from
   *     "vendor known but request invalid"),
   *   - `BadRequestException` when the shape gate rejects the payload OR the
   *     SSRF guard rejects a URL/host field (deployed envs only — see
   *     `isDeployedEnv`),
   *   - `MethodNotAllowedException` when the vendor has `testable === false`
   *     OR no test adapter registered.
   */
  async validateAndRun(vendor: string, fields: Record<string, unknown>, organizationId?: string): Promise<CredentialTestResponseDTO> {
    this.validateFieldsShape(vendor, fields);
    await this.ssrfGuard.enforceCredentialFieldsSsrfGuard(vendor, fields);
    const schema = this.getSchema(vendor);
    if (!schema.testable) {
      throw new MethodNotAllowedException(`No test adapter registered for vendor "${vendor}".`);
    }
    // The test uses the TLS setting that a run will use. (svc-035-02)
    const asInARun = vendor === 'kafka' ? { ...fields, ssl: kafkaUsesTls(fields.ssl) } : fields;
    return this.probeClient.runTest(vendor, asInARun, organizationId);
  }

  /**
   * Schema-driven shape validation for credential-test submissions. Throws
   * `BadRequestException` (Nest serialises to 400) when:
   *   - The vendor declares any field with `required: true` whose value is
   *     missing from `fields` (and which isn't gated invisible by a
   *     `requiredWhen` discriminator that doesn't currently match).
   *   - `fields` contains a key not declared in the vendor's schema.
   *   - A declared field's value doesn't match its schema-typed primitive kind
   *     (string for text/url/password/pem/file/select; number for number).
   *
   * Mirrors the shape-check half of `validateMetadataPatch` /
   * `validateCredsShape` in `connectorInstance.service.ts` but is keyed off the
   * registry's `CredentialSchemaDTO` rather than the per-(vendor, authType) DTO
   * class. The two paths diverge on purpose — the persistence path runs the
   * heavier DTO+class-validator pipeline (URL parse, SSRF guard, etc.), while
   * the test path only needs to keep malformed payloads out of the runner
   * adapter so the adapter's contract holds.
   *
   * Throws `NotFoundException` for an unregistered vendor so callers can
   * distinguish "no such vendor" from "vendor known but request invalid".
   *
   * Private — external callers must go through `validateAndRun()` so the
   * shape gate and adapter call always travel together.
   */
  private validateFieldsShape(vendor: string, fields: Record<string, unknown>): void {
    const schema = this.getSchema(vendor);
    const byKey = new Map(schema.fields.map((f) => [f.key, f]));
    const errors: Array<{ property: string; constraints: Record<string, string> }> = [];

    // 1) Unknown-key check. Catches typos that would otherwise hit the adapter
    //    and produce a vendor-specific error message instead of a clean 400.
    for (const key of Object.keys(fields)) {
      if (!byKey.has(key)) {
        errors.push({
          property: key,
          constraints: { unknown: `'${key}' is not a declared credential field for vendor '${schema.vendor}'` },
        });
      }
    }

    // 2) Required-field + type-kind check. `requiredWhen` makes a field
    //    conditionally required based on a sibling's value — when the
    //    discriminator is unset OR doesn't match, the gated field is treated
    //    as not-required for this submission.
    for (const field of schema.fields) {
      const value = fields[field.key];

      const conditionallyRequired = field.requiredWhen ? matchesRequiredWhen(fields[field.requiredWhen.fieldKey], field.requiredWhen.equals) : null;
      const isRequired = field.requiredWhen !== undefined ? conditionallyRequired === true : field.required;

      if (value === undefined || value === null || value === '') {
        if (isRequired) {
          errors.push({
            property: field.key,
            constraints: { required: `'${field.key}' is required` },
          });
        }
        // Field absent but optional — nothing else to validate.
        continue;
      }

      const expected = field.type === 'number' ? 'number' : 'string';
      if (typeof value !== expected) {
        errors.push({
          property: field.key,
          constraints: { type: `'${field.key}' must be a ${expected} (schema type '${field.type}')` },
        });
      }

      // 3) SELECT membership. A select field's (string) value must be one of the
      //    vendor's declared option values. Without this, a bogus-but-string
      //    discriminator (e.g. sftp authMode:'bogus') clears the shape gate,
      //    matches no `requiredWhen.equals` clause, and makes EVERY gated sibling
      //    read as not-required — so an under-specified payload reaches the
      //    adapter with its conditionally-required fields silently dropped.
      //    Rejecting the unknown discriminator here turns that into a clean 400.
      //    Guarded on `typeof value === 'string'` so a non-string value (already
      //    flagged by the type check above) is not double-reported.
      if (field.type === 'select' && typeof value === 'string') {
        const allowed = (field.options ?? []).map((o) => o.value);
        if (!allowed.includes(value)) {
          errors.push({
            property: field.key,
            constraints: { oneOf: `'${field.key}' must be one of: ${allowed.map((v) => `'${v}'`).join(', ')}` },
          });
        }
      }
    }

    if (errors.length > 0) {
      throw new BadRequestException({
        message: `Invalid credential shape for vendor '${schema.vendor}'`,
        errors,
      });
    }
  }
}
