import { AssistToolNameENUM } from '@kineticflux/shared-dto';

// Round-4 Task 1 (forensics finding A, 2026-07-19): tool RESULTS that are schema
// METADATA by construction (field names/types/labels — never live secret values)
// and whose purpose is defeated by key-name redaction. CredentialFieldDTO's
// per-field identifier property is literally named `key`, which collides with
// secret-pattern-detector.ts's SENSITIVE_KEY_SEGMENTS ('key' is a member) — every
// vendor's credential schema was being persisted as `{"key":"[REDACTED]",...}`,
// defeating get_credential_schema's entire purpose (telling the model the real
// field names to collect). Scoped by tool name, result-direction only — never add
// a tool here whose result can echo user-supplied or vault-derived VALUES.
export const REDACTION_EXEMPT_TOOL_RESULTS: ReadonlySet<AssistToolNameENUM> = new Set([AssistToolNameENUM.GET_CREDENTIAL_SCHEMA]);
