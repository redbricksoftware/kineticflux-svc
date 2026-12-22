import { looksLikeSecret, redactSecretsFromText, SECRET_REDACTION_SENTINEL } from '../../assist/tools/mutation/secret-pattern-detector.js';

/**
 * Keeps the author's secrets out of the findings of a template scan (svc-910-02).
 * A finding says where the problem is; the reviewer does not need the secret itself.
 */

/** More than a finding shows. It also keeps the patterns below cheap for hostile text. */
const MAX_TEXT_LENGTH = 600;
const MAX_HOST_LENGTH = 250;

const DOTTED_PATH_RE = /^[\w-]+(?:\.[\w-]+)+$/;
const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
/** `name=value`, in a query or in prose. */
const ASSIGNMENT_RE = /([\w.-]+=)(?:"[^"]*"|'[^']*'|[^&\s,;)]+)/g;
const NAME_SEPARATORS_RE = /([\s'"`()[\]{}|,:]+)/;

/**
 * `looksLikeSecret` for a name. Any path of three longer steps, such as
 * `customer.billing_address.postal_code`, has the form of a JWT, so a path counts
 * only when it starts like one, or when one of its steps looks like a secret.
 */
export function nameLooksLikeSecret(name: string): boolean {
  const text = name.trim();
  if (!DOTTED_PATH_RE.test(text)) return looksLikeSecret(text);
  return (text.startsWith('eyJ') && looksLikeSecret(text)) || text.split('.').some(looksLikeSecret);
}

/** Scheme, host and port: the target. The rest can carry a credential anywhere, also in the path. */
export function urlTarget(url: string): string {
  try {
    const { protocol, host, pathname, search, hash } = new URL(url);
    const more = pathname.length > 1 || search || hash;
    return `${protocol}//${host.slice(0, MAX_HOST_LENGTH)}/${more ? '…' : ''}`;
  } catch {
    return `${url.slice(0, url.indexOf('://'))}://${SECRET_REDACTION_SENTINEL}`;
  }
}

/** The text without secrets, for prose such as the detail of a finding. */
export function redactText(text: string): string {
  return aroundUuids(redactParts(text), redactSecretsFromText);
}

/** The same for a name: a field, a path of fields, or an id. */
export function redactName(name: string): string {
  // `Bearer …` is the one secret with a space in it.
  if (/^\s*bearer\s/i.test(name) && looksLikeSecret(name)) return SECRET_REDACTION_SENTINEL;
  return redactParts(name)
    .split(NAME_SEPARATORS_RE)
    .map((word) => aroundUuids(word, (part) => (nameLooksLikeSecret(part) ? redactSteps(part) : part)))
    .join('');
}

/** An error for the log: its message can quote the template. The stack frames stay as they are. */
export function redactError(err: unknown): string {
  if (!(err instanceof Error)) return redactText(String(err));
  const frames = (err.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
  return [`${err.name}: ${redactText(err.message)}`, ...frames].join('\n');
}

function redactSteps(path: string): string {
  if (!DOTTED_PATH_RE.test(path) || path.startsWith('eyJ')) return SECRET_REDACTION_SENTINEL;
  return path
    .split('.')
    .map((step) => (looksLikeSecret(step) ? SECRET_REDACTION_SENTINEL : step))
    .join('.');
}

/** Ids of nodes and edges are made of UUIDs, and would otherwise look like secrets. */
function aroundUuids(text: string, redact: (part: string) => string): string {
  return text
    .split(UUID_RE)
    .map((part, i) => (i % 2 === 1 ? part : redact(part)))
    .join('');
}

function redactParts(text: string): string {
  return cut(text)
    .replace(/\S+/g, (word) => (word.includes('://') ? redactUrl(word) : word))
    .replace(ASSIGNMENT_RE, `$1${SECRET_REDACTION_SENTINEL}`);
}

/** `word` holds a URL, and may have other text before it, as in `{"url":"https://…`. */
function redactUrl(word: string): string {
  const start = word.slice(0, word.indexOf('://')).search(/[a-z][a-z0-9+.-]*$/i);
  return start < 0 ? word.slice(0, word.indexOf('://') + 3) + SECRET_REDACTION_SENTINEL : word.slice(0, start) + urlTarget(word.slice(start));
}

/** Cuts the middle out, with the words at the cut: half a secret is not recognised as one. */
function cut(text: string): string {
  if (text.length <= MAX_TEXT_LENGTH) return text;
  const half = MAX_TEXT_LENGTH / 2;
  return `${text.slice(0, half).replace(/\S+$/, '')}…${text.slice(-half).replace(/^\S+/, '')}`;
}
