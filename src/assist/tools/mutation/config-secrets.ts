import { AssistToolNameENUM, InputTypeENUM } from '@kineticflux/shared-dto';
import type { AssistToolWorkingFlowData } from '../types.js';
import { hasSecretForm, isOpaqueBuiltin, isSensitiveKey, looksLikeBearerToken, redactSecretsDeep, SECRET_REDACTION_SENTINEL, secretKind } from './secret-pattern-detector.js';

/**
 * Secrets in the configuration of a step, told apart from ordinary values (svc-016-02, svc-023-02).
 *
 * `redactSecretsDeep` guesses, because it sees values of which nothing is known. Here the manifest
 * says which inputs hold a secret, so in the others only three things count as one: a form that only
 * credentials have, a literal under a credential's name, and random characters where neither the
 * name nor the text itself explains them. The spreadsheet of a step and the `key` of an S3 object pass.
 *
 * What cannot be told apart passes: a credential without any form of its own (32 hex digits, say)
 * in a field that is named like an identifier.
 */

interface ConfigInput {
  name: string;
  type: unknown;
}

const segmentsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** The words that make a credential of a `key`. Without one it names a thing: an object, an issue, a partition. */
const KEY_OF_CREDENTIAL = new Set(['api', 'access', 'secret', 'private', 'encryption', 'signing', 'auth', 'master', 'account', 'service', 'shared', 'subscription', 'license', 'app', 'application', 'client', 'admin', 'deploy', 'ssh']);
/** The words that make a place in a list, or a number, of a `token`. */
const TOKEN_OF_LIST = new Set(['page', 'next', 'continuation', 'sync', 'cursor', 'count', 'limit', 'max', 'min', 'cap', 'idempotency', 'type']);

/** Whether a field of this name holds a credential: `apiKey` and `authToken` do, `issueKey` and `pageToken` do not. */
export function isCredentialName(name: string): boolean {
  if (!isSensitiveKey(name)) return false;
  const segments = segmentsOf(name);
  const rest = segments.filter((s) => s !== 'key' && s !== 'token');
  if (rest.length === segments.length || rest.some(isSensitiveKey)) return true;
  return segments.includes('token') ? !rest.some((s) => TOKEN_OF_LIST.has(s)) : rest.some((s) => KEY_OF_CREDENTIAL.has(s));
}

const IDENTIFIER_WORDS = new Set(
  'id ids key token cursor arn urn url uri link path hash sha checksum etag digest ref guid uuid name file folder directory bucket object sid model version range table dataset topic queue channel prefix filename slug'.split(' '),
);
const isIdentifierName = (name: string | undefined): boolean => name !== undefined && segmentsOf(name).some((s) => IDENTIFIER_WORDS.has(s));

const WORD = /^(?:[A-Z]?[a-z]{1,20}|[A-Z]{1,20})?\d{0,4}$|^\d+(?:[a-z]{1,2})?$/;
/** Words and numbers, as in a path or a slug, not random characters. */
function isMadeOfWords(text: string): boolean {
  const parts = text
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  return parts.every((p) => WORD.test(p)) && parts.join('').length / parts.length >= 3;
}

const withoutTemplates = (text: string): string => text.replace(/\{\{[^{}]*\}\}/g, '');

/** A value that is written out, not an expression or a reference that is resolved at run time. */
function isLiteral(text: string): boolean {
  const rest = withoutTemplates(text)
    .replace(/^\s*(?:bearer|basic|token)\b/i, '')
    .trim();
  return rest !== '' && !/^KF_VAR_[A-Za-z0-9_]+$/.test(rest);
}

/** base64 of `user:password`. */
function isBasicCredential(text: string): boolean {
  return /^[\x20-\x7e]*:[\x20-\x7e]+$/.test(Buffer.from(text, 'base64').toString('latin1'));
}

function isSecretText(raw: string, name: string | undefined, formsOnly: boolean): boolean {
  if (name !== undefined && isCredentialName(name) && isLiteral(raw)) return true;
  const text = withoutTemplates(raw);
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) return true;
  if (/\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/=]{16,}/i.test(text)) return true;
  // The password of a URL or connection string.
  if (/[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@]{0,200}:[^\s/@]{1,200}@/i.test(text)) return true;
  for (const [, value] of text.matchAll(/\b(?:api_?key|access_?token|client_?secret|password|pwd)=([^\s&;"',]{8,})/gi)) if (/\d/.test(value) && /[a-z]/i.test(value)) return true;
  for (const [, scheme, token] of text.matchAll(/\b(bearer|basic)\s+([A-Za-z0-9+/=_~.-]{8,})/gi)) {
    if (scheme.toLowerCase() === 'basic' ? isBasicCredential(token) : looksLikeBearerToken(token.replace(/\.+$/, ''))) return true;
  }
  for (const run of text.match(/[A-Za-z0-9][A-Za-z0-9+/_~.-]{7,}/g) ?? []) {
    const word = run.replace(/[.~-]+$/, '');
    if ([word, ...word.split('/')].some(hasSecretForm)) return true;
    // An AWS secret access key has no prefix, but always this length and all kinds of characters.
    if (/^[A-Za-z0-9+/]{40}$/.test(word) && /\d/.test(word) && /[a-z]/.test(word) && /[A-Z]/.test(word) && !isMadeOfWords(word)) return true;
  }
  if (formsOnly) return false;
  const isRandom = secretKind(text) === 'entropy' || (/^[0-9a-f]{32,}$/i.test(text.trim()) && /\d/.test(text) && /[a-f]/i.test(text));
  return isRandom && !isIdentifierName(name) && !isMadeOfWords(text.trim());
}

/** A copy of an ordinary field's value with each secret in it replaced, and whether there was one. */
function hideKnownSecrets(value: unknown, name: string | undefined, formsOnly = false, depth = 0): { hidden: unknown; found: boolean } {
  if (depth > 64) return { hidden: SECRET_REDACTION_SENTINEL, found: true };
  if (typeof value === 'string' || typeof value === 'number') {
    const found = typeof value === 'string' ? isSecretText(value, name, formsOnly) : name !== undefined && isCredentialName(name);
    return { hidden: found ? SECRET_REDACTION_SENTINEL : value, found };
  }
  if (typeof value !== 'object' || value === null || isOpaqueBuiltin(value)) return { hidden: value, found: false };
  if (Array.isArray(value)) {
    const items = value.map((v) => hideKnownSecrets(v, name, formsOnly, depth + 1));
    return { hidden: items.map((i) => i.hidden), found: items.some((i) => i.found) };
  }
  // A row such as { key: 'X-Api-Key', value: '…' }: the name of the value stands beside it.
  const row = value as Record<string, unknown>;
  const rowName = [row.key, row.name, row.header, row.fieldName].find((n) => typeof n === 'string');
  const entries = Object.entries(row).map(([k, v]) => [k, hideKnownSecrets(v, k === 'value' && rowName !== undefined ? rowName : k, formsOnly, depth + 1)] as const);
  return { hidden: Object.fromEntries(entries.map(([k, h]) => [k, h.hidden])), found: entries.some(([, h]) => h.found) };
}

const REFERENCE = /^(?:KF_VAR_[A-Za-z0-9_]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

/** The value of one field with every secret replaced by the sentinel, and whether there was one. */
export function hideSecretsInField(input: ConfigInput | undefined, value: unknown): { hidden: unknown; found: boolean } {
  if (!input) return broad(value);
  if (input.type === InputTypeENUM.SECRET || input.type === InputTypeENUM.SECRET_FILE) {
    // It takes a reference. Any other text in it is the secret, whatever it looks like.
    return typeof value === 'string' && value !== '' && !REFERENCE.test(value) ? { hidden: SECRET_REDACTION_SENTINEL, found: true } : broad(value);
  }
  if (!isCredentialName(input.name)) return hideKnownSecrets(value, input.name);
  // An ordinary input that holds a credential all the same, such as the `apiKey` of the webhook trigger. No name excuses its value.
  const known = hideKnownSecrets(value, undefined);
  return known.found ? known : broad(value);
}

/** The check for a value of which nothing is known. */
function broad(value: unknown): { hidden: unknown; found: boolean } {
  const hidden = redactSecretsDeep(value);
  return { hidden, found: JSON.stringify(hidden) !== JSON.stringify(value) };
}

/**
 * A copy without the secrets of a value that comes with no manifest, such as the result of a tool or
 * an answer in a form. The names beside the values say what they are for. `formsOnly` is for values
 * that nothing names at all, the free inputs of a run: random text in them is not taken for a secret.
 */
export function hideSecretsInValue(value: unknown, name?: string, formsOnly = false): unknown {
  return hideKnownSecrets(value, name, formsOnly).hidden;
}

const RUN_INPUTS_SHOWN = 2_000;

/** The inputs of a run, for the person who is asked to confirm it. */
export function describeRunInputs(inputs: Record<string, unknown> | undefined): string {
  if (!inputs || Object.keys(inputs).length === 0) return '';
  const text = JSON.stringify(hideSecretsInValue(inputs, undefined, true));
  return ` Inputs: ${text.length > RUN_INPUTS_SHOWN ? `${text.slice(0, RUN_INPUTS_SHOWN)}… (${text.length - RUN_INPUTS_SHOWN} more characters)` : text}`;
}

/** Why a run cannot take these inputs, or null. A production run is confirmed first, and then runs from the stored arguments, which hold no secrets. */
export function runInputsProblem(mode: 'test' | 'prod', inputs: Record<string, unknown> | undefined): string | null {
  if (holdsSentinel(inputs)) return `inputs contain ${SECRET_REDACTION_SENTINEL}, which stands for a value that is hidden from you. Ask the user for the value.`;
  if (mode === 'prod' && hideKnownSecrets(inputs, undefined, true).found) return 'inputs contain a credential. Keep it in a secret field or a connection of the flow, not in the inputs of a run.';
  return null;
}

/** Whether a value stands for one that was hidden. Written into a flow it would replace the real one. */
export function holdsSentinel(value: unknown): boolean {
  return JSON.stringify(value ?? null).includes(JSON.stringify(SECRET_REDACTION_SENTINEL));
}

/**
 * The arguments of a tool call as the browser and the conversation may have them. For a tool that
 * edits the flow, each value is judged by the input it is meant for, as the tool itself does, so
 * that a confirmed call can still be run from the stored arguments.
 */
export function hideSecretsInToolArgs(toolName: string, args: unknown, flow: AssistToolWorkingFlowData | undefined, components: unknown): unknown {
  const edit = args as Record<string, unknown> | null;
  if (typeof edit !== 'object' || edit === null) return redactSecretsDeep(args);
  if (toolName === (AssistToolNameENUM.RUN_FLOW as string) || toolName === (AssistToolNameENUM.RUN_FLOW_BY_ID as string)) {
    const { inputs, ...rest } = edit;
    return { ...(redactSecretsDeep(rest) as object), ...(inputs === undefined ? {} : { inputs: hideSecretsInValue(inputs, undefined, true) }) };
  }
  if (!flow) return redactSecretsDeep(args);
  const inputOf = (componentId: unknown, field: unknown) =>
    (components as { listManifests: () => ReadonlyArray<{ componentId: string; inputs: ConfigInput[] }> })
      .listManifests()
      .find((m) => m.componentId === componentId)
      ?.inputs.find((i) => i.name === field);
  const setField = (change: unknown): unknown => {
    if (typeof change !== 'object' || change === null || !('value' in change)) return redactSecretsDeep(change);
    const { value, ...rest } = change as { vertexId?: unknown; fieldName?: unknown; value: unknown };
    const componentId = (flow.nodes.find((n) => n.id === rest.vertexId)?.data as { componentId?: unknown } | undefined)?.componentId;
    return { ...(redactSecretsDeep(rest) as object), value: hideSecretsInField(inputOf(componentId, rest.fieldName), value).hidden };
  };
  const config = (node: unknown, key: 'config' | 'initialConfig'): unknown => {
    const { [key]: values, ...rest } = (node ?? {}) as Record<string, unknown>;
    if (typeof values !== 'object' || values === null || Array.isArray(values)) return redactSecretsDeep(node);
    const hidden = Object.entries(values as Record<string, unknown>).map(([field, value]) => {
      const input = inputOf(rest.componentId, field);
      return [field, input ? hideSecretsInField(input, value).hidden : (redactSecretsDeep({ [field]: value }) as Record<string, unknown>)[field]];
    });
    return { ...(redactSecretsDeep(rest) as object), [key]: Object.fromEntries(hidden) as unknown };
  };
  switch (toolName as AssistToolNameENUM) {
    case AssistToolNameENUM.SET_FIELD_VALUE:
      return setField(edit);
    case AssistToolNameENUM.PROPOSE_FLOW_FIX:
      return Array.isArray(edit.changes) ? { ...(redactSecretsDeep({ ...edit, changes: null }) as object), changes: edit.changes.map(setField) } : redactSecretsDeep(args);
    case AssistToolNameENUM.ADD_NODE:
      return config(edit, 'initialConfig');
    case AssistToolNameENUM.GENERATE_FLOW:
      return Array.isArray(edit.nodes) ? { ...(redactSecretsDeep({ ...edit, nodes: null }) as object), nodes: edit.nodes.map((n) => config(n, 'config')) } : redactSecretsDeep(args);
    default:
      return redactSecretsDeep(args);
  }
}
