import { Injectable, NotFoundException } from '@nestjs/common';
import type { CredentialSchemaDTO } from '@kineticflux/shared-dto';
import { adpCredentialSchema } from '@kineticflux/runner/dist/connectors/adp';
import { s3CredentialSchema } from '@kineticflux/runner/dist/connectors/s3';
import { sftpCredentialSchema } from '@kineticflux/runner/dist/connectors/sftp';

/**
 * Aggregates the per-vendor credentialSchema exports from the runner package
 * into a single in-process registry. The runner ships build-time-stable
 * manifests, so a Map keyed by vendor slug is sufficient — no caching layer
 * needed beyond Node's module cache.
 *
 * Phase 1 ships ADP only; Phase 3 will widen this to every connector.
 */
@Injectable()
export class CredentialSchemaService {
  private readonly registry: ReadonlyMap<string, CredentialSchemaDTO> = new Map([
    ['adp', adpCredentialSchema],
    ['s3', s3CredentialSchema],
    ['sftp', sftpCredentialSchema],
  ]);

  forVendor(vendor: string): CredentialSchemaDTO {
    const schema = this.registry.get(vendor);
    if (!schema) {
      throw new NotFoundException(`No credential schema registered for vendor "${vendor}".`);
    }
    return schema;
  }

  vendors(): readonly string[] {
    return Array.from(this.registry.keys());
  }
}
