/**
 * MCP server credential shapes (vendor='mcp'). Two auth modes, both keyed off
 * shared enum members (BEARER / NONE) rather than an mcp-specific authType —
 * which is why the envelope arms carry the explicit `vendor: 'mcp'`
 * discriminator, exactly like the generic_http arms.
 *
 * Unlike every other vendor here, mcp has NO `MaterialiserEntry`: both modes
 * are resolved by facade branches in ConnectorInstanceInternalService (the NONE
 * mode short-circuits before the Vault read, so it cannot go through the
 * registry, which runs only after a SecretRef has been decrypted). This file is
 * therefore types-only and is intentionally NOT spread into
 * ALL_MATERIALISER_ENTRIES.
 */

/**
 * MCP over Bearer auth. `serverUrl` is non-secret and lives on
 * instance.metadata; `token` is type=password and lives in Vault. Both cross to
 * the runner — it opens the MCP session itself, so nothing is withheld.
 */
export interface ResolvedMcpBearerCredentials {
  readonly serverUrl: string;
  readonly token: string;
}

/**
 * Unauthenticated MCP. `serverUrl` lives on instance.metadata and is the only
 * field forwarded. Resolution short-circuits before the SecretRef lookup, so no
 * Vault payload is read even when the instance happens to carry a SecretRef
 * (mcp is NOT in the create-time vault-less allowlist that generic_http/NONE
 * and OLLAMA_CONNECTION are in — see ConnectorInstanceService).
 */
export interface ResolvedMcpNoneCredentials {
  readonly serverUrl: string;
}
