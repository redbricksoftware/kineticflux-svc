import { assertPublicUrlAsync } from '@kineticflux/shared-dto/network';
import { isDeployedEnv } from '../config/isDeployedEnv.js';

/**
 * SSRF gate for an Assist Ollama `baseUrl` before it is handed to the LLM SDK
 * (Anthropic client `baseURL`) at resolve/build time.
 *
 * Policy mirrors the `listOllamaModels` probe (ASSIST-OLLAMA-LOCAL): in
 * **production/staging** the full DNS-resolving public-URL check applies
 * unchanged (scheme/userinfo/loopback/resolved-IP blocklist via
 * `assertPublicUrlAsync`); in **dev/test** the check is skipped, because svc runs
 * on the developer's machine and the "Ollama (local)" provider's whole purpose is
 * to reach a locally-running Ollama at `http://localhost:11434` — a legitimate
 * local integration, not an SSRF-into-internals path. `isDeployedEnv()` is the
 * single gate, so no relaxation is ever possible in the cloud.
 *
 * Only Assist's admin/user-configured Ollama baseUrl flows through here; it is NOT
 * a general-purpose replacement for `assertPublicUrlAsync`.
 */
export async function assertAssistBaseUrlAllowed(baseUrl: string): Promise<void> {
  if (isDeployedEnv()) {
    await assertPublicUrlAsync(baseUrl, 'baseUrl');
  }
}
