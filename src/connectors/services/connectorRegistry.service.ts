import { Injectable, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { CredentialTestResponseDTO, CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import type { CredentialSchemaDTO } from '@kineticflux/shared-dto';
import { adpCredentialSchema, adpTestCredentials } from '@kineticflux/runner/dist/connectors/adp';
import { s3CredentialSchema, s3TestCredentials } from '@kineticflux/runner/dist/connectors/s3';
import { sftpCredentialSchema, sftpTestCredentials } from '@kineticflux/runner/dist/connectors/sftp';

/**
 * Per-vendor test adapter contract. Each adapter runs the smallest authenticated
 * read against the vendor so a misconfig surfaces as a 4xx instead of by burning
 * a real workload.
 */
type TestAdapter = (
  fields: Record<string, string>,
) => Promise<{ ok: true } | { ok: false; reason: string }>;

export interface ConnectorRegistration {
  schema: CredentialSchemaDTO;
  /** Absent for vendors with `schema.testable === false` (verified by the
   *  completeness spec). */
  testAdapter?: TestAdapter;
}

/**
 * Single per-vendor registry that fuses what used to be `CredentialSchemaService`
 * (the field-shape DTO consumed by the canvas auth modal) and
 * `CredentialTestService` (the runner-side test adapter that probes credentials
 * without persisting).
 *
 * Combining them into one Map keyed by vendor slug guarantees the two halves
 * stay aligned — a vendor with `testable: true` MUST register a testAdapter,
 * and vice-versa. The `completeness` spec enforces this in CI so misalignment
 * can't silently land.
 *
 * The runner ships build-time-stable manifests, so no caching layer is needed
 * beyond Node's module cache.
 */
@Injectable()
export class ConnectorRegistryService {
  private readonly registry: ReadonlyMap<string, ConnectorRegistration> = new Map([
    ['adp', { schema: adpCredentialSchema, testAdapter: adpTestCredentials as unknown as TestAdapter }],
    ['s3', { schema: s3CredentialSchema, testAdapter: s3TestCredentials as unknown as TestAdapter }],
    ['sftp', { schema: sftpCredentialSchema, testAdapter: sftpTestCredentials as unknown as TestAdapter }],
  ]);

  /** Iterator over `[vendor, registration]` pairs. */
  entries(): IterableIterator<[string, ConnectorRegistration]> {
    return this.registry.entries();
  }

  /** Registered vendor slugs. */
  vendors(): readonly string[] {
    return Array.from(this.registry.keys());
  }

  /**
   * Strict schema lookup. Throws `NotFoundException` when the vendor has no
   * registration. Use this on caller paths where a missing vendor is a 404
   * (canvas auth modal, controller routes).
   */
  getSchema(vendor: string): CredentialSchemaDTO {
    const reg = this.registry.get(vendor);
    if (!reg) {
      throw new NotFoundException(`No credential schema registered for vendor "${vendor}".`);
    }
    return reg.schema;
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
    return this.registry.get(vendor)?.schema ?? null;
  }

  /**
   * Run the runner test adapter for the named vendor with the supplied form
   * fields and map the adapter result into a `CredentialTestResponseDTO`.
   *
   * Throws `MethodNotAllowedException` when the vendor declares
   * `schema.testable === false` OR has no test adapter registered — both
   * represent the "vendor does not support credential testing" failure mode
   * from the caller's perspective.
   */
  async run(vendor: string, fields: Record<string, string>): Promise<CredentialTestResponseDTO> {
    const adapter = this.getTestAdapter(vendor);
    const start = Date.now();
    const result = await adapter(fields);
    const durationMs = Date.now() - start;
    if (result.ok) {
      return { status: CredentialTestStatusENUM.VERIFIED, durationMs };
    }
    return { status: CredentialTestStatusENUM.FAILED, durationMs, reason: result.reason };
  }

  /**
   * Returns the raw test adapter for the named vendor. Throws
   * `MethodNotAllowedException` when the vendor either has no adapter
   * registered OR declares `schema.testable === false`. Both conditions
   * collapse to "vendor does not support credential testing".
   *
   * `NotFoundException` is reserved for genuinely-unknown vendors (no
   * registration at all) so callers can distinguish a typo from a vendor
   * that's registered-but-not-testable.
   */
  getTestAdapter(vendor: string): TestAdapter {
    const reg = this.registry.get(vendor);
    if (!reg) {
      throw new NotFoundException(`No connector registered for vendor "${vendor}".`);
    }
    if (!reg.testAdapter || !reg.schema.testable) {
      throw new MethodNotAllowedException(`No test adapter registered for vendor "${vendor}".`);
    }
    return reg.testAdapter;
  }
}
