import { BadRequestException } from '@nestjs/common';
import type { ConnectorInstance } from '@kineticflux/shared-dto';

/**
 * Credential shape for an Ollama ConnectorInstance
 * (authType=OLLAMA_CONNECTION). Unique among supported authTypes in that
 * the only "credential" is a non-secret baseUrl stored on
 * ConnectorInstance.metadata — no Vault payload, no SecretRef. The
 * resolver short-circuits before the SecretRef lookup for this authType.
 * SSRF protection on the baseUrl is enforced at the test-credential
 * boundary in svc (see ConnectorRegistryService.ollamaTestWithSsrfGate) and
 * at egress (resolveCredentialsEnvelope → CredentialSsrfGuardService;
 * CONNSAVE-SSRF). This materialiser itself does not re-validate the URL — it
 * just returns whatever metadata.baseUrl says.
 */
export interface ResolvedOllamaCredentials {
  readonly baseUrl: string;
}

export function materialiseOllama(connectorInstanceId: string, instance: ConnectorInstance): ResolvedOllamaCredentials {
  const meta = (instance.metadata ?? {}) as { baseUrl?: unknown };
  if (typeof meta.baseUrl !== 'string' || !meta.baseUrl) {
    throw new BadRequestException(`Ollama ConnectorInstance ${connectorInstanceId} metadata.baseUrl is missing or not a string`);
  }
  return { baseUrl: meta.baseUrl };
}
