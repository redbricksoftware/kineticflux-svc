import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Injectable, Logger, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { CredentialTestResponseDTO, CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import { internalHmacCanonicalStringV2 } from '@kineticflux/shared-dto/network';
import { mayCarrySecrets } from '../../shared/config/internalHttpHosts.js';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';

export const PROBE_PATH = '/probe/credential-test';
export const PROBE_URL_ENV = 'RUNNER_PROBE_URL';
export const PROBE_TOKEN_ENV = 'PROBE_INTERNAL_TOKEN';
export const PROBE_TIMEOUT_MS = 40_000;

export const PROBE_UNAVAILABLE_REASON = 'The connection test service is temporarily unavailable. Your credentials were not rejected — please try again shortly.';
export const PROBE_BUSY_REASON = 'Too many connection tests are running right now. Please wait a moment and try again.';

function sha256Hex(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

/**
 * Signed HTTP client for the runner image's `probe` mode.
 *
 * Uses its own secret (`PROBE_INTERNAL_TOKEN`, never `SVC_INTERNAL_TOKEN`),
 * signs every call with v2 internal HMAC (`method\npath\ntimestamp\nnonce\nsha256hex(body)`),
 * and never logs credential fields or puts them in URLs.
 */
@Injectable()
export class ProbeClientService {
  private readonly logger = new Logger(ProbeClientService.name);

  async runTest(vendor: string, fields: Record<string, unknown>, organizationId?: string): Promise<CredentialTestResponseDTO> {
    const { models: _models, ...result } = await this.ask(vendor, fields, organizationId);
    return result;
  }

  /** The models of an Ollama server, which its connection test reads anyway. */
  async ollamaModels(baseUrl: string, organizationId: string): Promise<string[]> {
    const { status, reason, models } = await this.ask('ollama', { baseUrl }, organizationId);
    if (status !== CredentialTestStatusENUM.VERIFIED) throw new Error(reason ?? PROBE_UNAVAILABLE_REASON);
    return models ?? [];
  }

  private async ask(vendor: string, fields: Record<string, unknown>, organizationId?: string): Promise<CredentialTestResponseDTO & { models?: string[] }> {
    const start = Date.now();
    const baseUrl = process.env[PROBE_URL_ENV]?.trim() ?? '';
    const token = process.env[PROBE_TOKEN_ENV]?.trim() ?? '';
    if (!baseUrl || !token) {
      this.logger.error('Credential-test probe service is not configured (missing RUNNER_PROBE_URL or PROBE_INTERNAL_TOKEN)');
      return {
        status: CredentialTestStatusENUM.FAILED,
        durationMs: Date.now() - start,
        reason: PROBE_UNAVAILABLE_REASON,
      };
    }
    if (!mayCarrySecrets(baseUrl)) {
      this.logger.error('Refusing to call RUNNER_PROBE_URL: it is not https, and its host is neither this machine nor in INTERNAL_HTTP_HOSTS');
      return {
        status: CredentialTestStatusENUM.FAILED,
        durationMs: Date.now() - start,
        reason: PROBE_UNAVAILABLE_REASON,
      };
    }

    const endpoint = `${baseUrl.replace(/\/+$/, '')}${PROBE_PATH}`;
    const body = JSON.stringify({ vendor, fields, ...(organizationId ? { organizationId } : {}) });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString('hex');
    const signature = createHmac('sha256', token)
      .update(internalHmacCanonicalStringV2('POST', PROBE_PATH, timestamp, nonce, sha256Hex(body)))
      .digest('hex');

    let res: Response;
    try {
      res = await fetchNoRedirect(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-internal-sig-version': '2',
          'x-internal-timestamp': timestamp,
          'x-internal-nonce': nonce,
          'x-internal-signature': signature,
        },
        body,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
    } catch (err) {
      this.logger.warn('Credential-test probe service unreachable', {
        vendor,
        organizationId,
        errType: err instanceof Error ? err.name : typeof err,
      });
      return {
        status: CredentialTestStatusENUM.FAILED,
        durationMs: Date.now() - start,
        reason: PROBE_UNAVAILABLE_REASON,
      };
    }

    const durationMs = Date.now() - start;
    if (res.status === 404) {
      throw new NotFoundException(`No connector registered for vendor "${vendor}".`);
    }
    if (res.status === 405) {
      throw new MethodNotAllowedException(`No test adapter registered for vendor "${vendor}".`);
    }
    if (res.status === 429) {
      return { status: CredentialTestStatusENUM.FAILED, durationMs, reason: PROBE_BUSY_REASON };
    }
    if (!res.ok) {
      this.logger.warn('Credential-test probe service returned unexpected status', { vendor, organizationId, status: res.status });
      return { status: CredentialTestStatusENUM.FAILED, durationMs, reason: PROBE_UNAVAILABLE_REASON };
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      this.logger.error('Credential-test probe service returned invalid JSON', { vendor, organizationId });
      return { status: CredentialTestStatusENUM.FAILED, durationMs, reason: PROBE_UNAVAILABLE_REASON };
    }

    if (typeof payload !== 'object' || payload === null) {
      return { status: CredentialTestStatusENUM.FAILED, durationMs, reason: PROBE_UNAVAILABLE_REASON };
    }
    const result = payload as { ok?: unknown; durationMs?: unknown; reason?: unknown; models?: unknown };
    const reportedMs = typeof result.durationMs === 'number' && Number.isFinite(result.durationMs) ? result.durationMs : durationMs;
    if (result.ok === true) {
      const models = Array.isArray(result.models) ? result.models.filter((m): m is string => typeof m === 'string') : undefined;
      return { status: CredentialTestStatusENUM.VERIFIED, durationMs: reportedMs, ...(models ? { models } : {}) };
    }
    if (result.ok === false && typeof result.reason === 'string') {
      return { status: CredentialTestStatusENUM.FAILED, durationMs: reportedMs, reason: result.reason };
    }
    return { status: CredentialTestStatusENUM.FAILED, durationMs: reportedMs, reason: PROBE_UNAVAILABLE_REASON };
  }
}
