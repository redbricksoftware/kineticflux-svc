import { Injectable, MethodNotAllowedException } from '@nestjs/common';
import { CredentialTestResponseDTO, CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import { adpTestCredentials } from '@kineticflux/runner/dist/connectors/adp';
import { s3TestCredentials } from '@kineticflux/runner/dist/connectors/s3';
import { sftpTestCredentials } from '@kineticflux/runner/dist/connectors/sftp';

type TestAdapter = (
  fields: Record<string, string>,
) => Promise<{ ok: true } | { ok: false; reason: string }>;

/**
 * Bridges svc → runner per-vendor `testCredentials` adapters. Each entry in
 * the registry calls the vendor's smallest authenticated read so a misconfig
 * surfaces as a 4xx, not by burning a real workload.
 *
 * Phase 1 ships ADP only — Phase 3 fills out the rest of the matrix.
 *
 * The service never persists; the caller (controller) is responsible for
 * recording lastTestStatus on the ConnectorInstance after a successful Save.
 */
@Injectable()
export class CredentialTestService {
  private readonly adapters: ReadonlyMap<string, TestAdapter> = new Map([
    ['adp', adpTestCredentials as unknown as TestAdapter],
    ['s3', s3TestCredentials as unknown as TestAdapter],
    ['sftp', sftpTestCredentials as unknown as TestAdapter],
  ]);

  async run(vendor: string, fields: Record<string, string>): Promise<CredentialTestResponseDTO> {
    const adapter = this.adapters.get(vendor);
    if (!adapter) {
      throw new MethodNotAllowedException(`No test adapter registered for vendor "${vendor}".`);
    }
    const start = Date.now();
    const result = await adapter(fields);
    const durationMs = Date.now() - start;
    if (result.ok) {
      return { status: CredentialTestStatusENUM.VERIFIED, durationMs };
    }
    return { status: CredentialTestStatusENUM.FAILED, durationMs, reason: result.reason };
  }
}
