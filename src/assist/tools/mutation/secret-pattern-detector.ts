// svc-04-F1 / svc-05-F1 / svc-06-F2: extended with modern provider prefixes and
// a Shannon-entropy heuristic so high-entropy credentials that do not carry a
// recognizable prefix are also rejected. This list is best-effort — key-based
// detection (isSensitiveKey) remains the primary gate. Review when new LLM
// connector types are added.
const PATTERNS: RegExp[] = [
  // --- Stripe ---
  /^sk_(test|live)_[A-Za-z0-9]{16,}$/,
  /^pk_(test|live)_[A-Za-z0-9]{16,}$/, // publishable key (still secret-shaped)
  // --- Bearer / JWT ---
  /^Bearer\s+\S{8}(?!\S*\s)/i, // the same as `\S{8,}$`, which throws for 8 million characters
  // --- Slack ---
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/,
  // --- GitHub ---
  /^ghp_[A-Za-z0-9]{36,}$/,
  // secretpatter-1-4: floor quantifier (was exact `{82}`) so the pattern survives PAT
  // format drift — a fine-grained PAT of any length >= 40 still matches, matching the
  // sibling `{36,}`/`{16,}` floor style. The `github_pat_` prefix keeps this specific
  // enough that widening the body length introduces no false positives.
  /^github_pat_[A-Za-z0-9_]{40,}$/,
  // --- AWS ---
  /^AKIA[A-Z0-9]{16}$/, // access key ID
  // --- Google ---
  /^AIzaSy[A-Za-z0-9_-]{33}$/,
  // --- Anthropic (svc-04-F1 / svc-05-F1) ---
  /^sk-ant-[A-Za-z0-9_-]{20,}$/,
  // --- OpenAI ---
  // secretpatter-1-3: this anchored `[A-Za-z0-9]{32,}` body only covers LEGACY
  // `sk-<32+ alnum>` keys — it canNOT match hyphenated project keys (`sk-proj-…`)
  // because the `-` after `sk-proj` falls outside the char class. The dedicated
  // `sk-proj-` pattern below is the precise net for project keys; the high-entropy
  // heuristic (>=32 chars, charset incl. `-`/`_`) is the backstop for either shape.
  /^sk-[A-Za-z0-9]{32,}$/, // legacy OpenAI secret key
  /^sk-proj-[A-Za-z0-9_-]{20,}$/, // OpenAI project key (allows `-`/`_`, floor-quantified)
  /^sk-(?:svcacct|admin|or-v1)-[A-Za-z0-9_-]{20,}$/, // OpenAI service account and admin keys, OpenRouter
  // --- Further vendors whose credentials have a prefix of their own ---
  /^(?:rk_(?:test|live)_|whsec_)[A-Za-z0-9+/=]{16,}$/, // Stripe restricted key and webhook secret
  /^xapp-[A-Za-z0-9-]{10,}$/, // Slack app token
  /^gh[ousr]_[A-Za-z0-9]{36,}$/, // GitHub OAuth, user, server and refresh tokens
  /^gl(?:pat|dt|rt|cbt)-[A-Za-z0-9_.-]{20,}$/, // GitLab
  /^ASIA[A-Z0-9]{16}$/, // temporary AWS access key ID
  /^ya29\.[A-Za-z0-9_-]{20,}$/, // Google OAuth access token
  /^GOCSPX-[A-Za-z0-9_-]{20,}$/, // Google OAuth client secret
  /^SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/, // SendGrid
  /^shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}$/, // Shopify
  /^ATATT3x[A-Za-z0-9_=.-]{20,}$/, // Atlassian
  /^lin_(?:api|oauth)_[A-Za-z0-9]{32,}$/, // Linear
  /^(?:ntn|secret)_[A-Za-z0-9]{40,}$/, // Notion
  /^pat-(?:na|eu|ap)\d-[a-f0-9-]{36}$/, // HubSpot
  /^pat[A-Za-z0-9]{14}\.[a-f0-9]{64}$/, // Airtable
  /^(?:gsk_|hf_|r8_|npm_|dop_v1_|glsa_|xkeysib-|NRAK-|PMAK-|pplx-|dapi)[A-Za-z0-9_-]{24,}$/, // Groq, Hugging Face, Replicate, npm, DigitalOcean, Grafana, Brevo, New Relic, Postman, Perplexity, Databricks
  /^[A-Za-z0-9_~.-]{3}8Q~[A-Za-z0-9_~.-]{31,34}$/, // Azure client secret
  // Note: generic 32+ char hex strings are intentionally omitted here — they
  // produce too many false positives (all-same-char hex values like 'A'.repeat(32)
  // are valid hex but clearly not secrets). High-entropy hex secrets are caught by
  // the Shannon-entropy heuristic below (which requires >3.5 bits/char).
];

/** Characters that nobody sees. Between those of a credential they would hide it from every check. */
export const INVISIBLE = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;

/** Three long parts with dots between. A JWT, but also a table (`warehouse.customers.addresses`) or a host. */
const THREE_PARTS = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;

/** Whether the whole text has a form that only credentials have. */
export function hasSecretForm(text: string): boolean {
  return PATTERNS.some((rx) => rx.test(text)) || (text.startsWith('eyJ') && THREE_PARTS.test(text));
}

/**
 * Sensitive word segments. A property key is considered sensitive when any of
 * its camelCase/snake_case segments exactly matches one of these words.
 * Segment-splitting prevents the original regex over-matches:
 *   - `key` no longer matches `monkey`, `keywords`, `jockey`, `donkey`
 *     because those are single segments that do not equal `key`.
 *   - `token` no longer matches `tokenCount` or `tokenLimit` if we
 *     decide those are non-sensitive; it DOES match `accessToken` and
 *     `authToken` (which split to […, 'token']).
 *
 * (AS1-FU1 tightening — replaces the bare substring regex in isSecretLeaf.)
 */
const SENSITIVE_KEY_SEGMENTS = new Set(['token', 'secret', 'password', 'key', 'authorization', 'bearer', 'credential', 'credentials']);

/**
 * Concatenations of known sensitive terms that carry NO internal split boundary
 * (e.g. `apikey`, `accesstoken`, `apitoken`). Written as one same-case run they
 * collapse to a single segment that does not equal any entry in
 * SENSITIVE_KEY_SEGMENTS, so they are matched against this table directly.
 *
 * Note: every compound here ends in a base sensitive word (`key`/`token`/`secret`)
 * that IS in SENSITIVE_KEY_SEGMENTS. So whenever a compound is split by a boundary
 * (`api_key`, `apiKey`, `APIKEY`→`API_KEY`-ish), the tail segment is already caught
 * by SENSITIVE_KEY_SEGMENTS. This table only exists for the no-boundary spelling.
 */
const SENSITIVE_KEY_COMPOUNDS = new Set(['apikey', 'accesstoken', 'apitoken', 'apisecret', 'authtoken', 'clientsecret', 'refreshtoken', 'idtoken']);

/**
 * Returns true when `key` contains a sensitive segment. Segments are derived
 * by splitting the key on camelCase boundaries (e.g. `apiKey` → `['api','key']`)
 * and on underscores/hyphens. Each segment is compared case-insensitively to
 * both SENSITIVE_KEY_SEGMENTS (base words) and SENSITIVE_KEY_COMPOUNDS
 * (no-boundary concatenations).
 *
 * SVC-SEC-150: the compound table is now tested PER SEGMENT, not only against the
 * full key. This catches a compound term carried as one segment of a larger key —
 * `user_apikey`, `sendgridApikey`, `slack_apitoken`, `x_apikey`, `myApikeyValue` —
 * which the previous full-key-only check missed (so their values were never
 * redacted). Exact-segment matching (never substring) still prevents the classic
 * over-matches: `monkey`, `keywords`, `jockey`, `donkey`, `apikeyboard` stay false.
 */
const SENSITIVE_KEY_CACHE = new Map<string, boolean>();
const MAX_SENSITIVE_KEY_CACHE = 4_096;

export function isSensitiveKey(key: string): boolean {
  const cached = SENSITIVE_KEY_CACHE.get(key);
  if (cached !== undefined) return cached;
  // Four boundary passes to handle all common naming conventions:
  //   1. lower→UPPER camelCase:    apiKey      → api_Key
  //   2. UPPER_run:                APIKey      → API_Key
  //   3. letter→digit boundary:   oauth2Token → oauth2_Token  (and api1Key → api1_Key)
  //   4. digit→letter boundary:   token2      → token_2  (maps to segment 'token')
  const normalised = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2') // one capital, not a run: a run is tried again from each of its letters
    .replace(/([a-zA-Z])(\d)/g, '$1_$2')
    .replace(/(\d)([a-zA-Z])/g, '$1_$2')
    .toLowerCase();
  const segments = normalised.split(/[^a-z0-9]+/).filter(Boolean);
  // A segment is sensitive when it is a known base word OR a known no-boundary
  // compound (e.g. `apikey`). Exact per-segment equality keeps `monkey`/`keywords`
  // (single non-matching segments) and `apikeyboard` (compound is not a standalone
  // segment) from over-matching.
  const result = segments.some((seg) => SENSITIVE_KEY_SEGMENTS.has(seg) || SENSITIVE_KEY_COMPOUNDS.has(seg));
  if (SENSITIVE_KEY_CACHE.size < MAX_SENSITIVE_KEY_CACHE) SENSITIVE_KEY_CACHE.set(key, result);
  return result;
}

/**
 * Shannon entropy of a string (bits per character).
 * Used as a fallback heuristic for high-entropy credentials that carry no
 * recognizable vendor prefix.
 */
function shannonEntropy(s: string): number {
  const freq = new Map<string, number>();
  for (const c of s) freq.set(c, (freq.get(c) ?? 0) + 1);
  let h = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

// High-entropy heuristic thresholds (svc-06-F2):
// A string is suspicious when it is 32+ chars drawn entirely from a
// base64/hex/alphanumeric charset AND has high Shannon entropy.
// Threshold 3.5 bits/char catches well-distributed secrets while
// staying well clear of natural-language text (~2–3 bits/char).
const ENTROPY_MIN_LENGTH = 32;
const ENTROPY_THRESHOLD = 3.5;
const ENTROPY_CHARSET_RX = /^[A-Za-z0-9+/=_\-~]+$/;

// A canonical UUID (8-4-4-4-12 hex) is treated as an org-owned identifier, never a
// credential. The high-entropy heuristic above otherwise flags ~90% of UUIDs (uuidv7
// ~89%, uuidv4 ~95%), which would redact flowId/flowRunId out of Assist tool args AND
// results and break both the observe→operate forward path (the model never sees a real
// id to pass to an operate tool) and confirm-resume (a suspended publish_flow_by_id /
// run_flow_by_id rebuilds its args from the redacted block, so flowId:'[REDACTED]' fails
// z.string().uuid() AFTER the user clicked confirm).
//
// SVC-SEC-156 — accuracy note (this is a DELIBERATE TRADE-OFF, not an absolute-safety
// claim): a few real credentials ARE shaped like UUIDs (e.g. Heroku API keys are v4
// UUIDs), and this content-heuristic exemption will NOT flag such a value. That gap is
// covered by the PRIMARY, key-based gate: a UUID-shaped secret stored under a sensitive
// key (`apiKey`, `token`, …) is still caught by isSensitiveKey. The exemption only
// suppresses the value-shape heuristic; it does not suppress key-based detection.
// (O4 security review HIGH-1.)
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A KF_VAR_* name is a SecretRef variable REFERENCE (the blessed
// `request_user_input(kind:secret)` → `{ variableName }` form), never the secret
// value itself — SecretRefsService.createFromForm mints `KF_VAR_<slug>_<rand>`.
// A long descriptive slug (e.g. `KF_VAR_client_certificate_pem_<rand>`, 38 chars)
// otherwise trips the 32+ char entropy heuristic below, so deepScanForSecret would
// reject a create_connector_instance / test_credentials call that references a
// credential by name — exactly the safe path the tools require. Exempt it here, for
// the same reason as CANONICAL_UUID: a reference is not a secret. The rand suffix is
// hex but the slug may contain any [a-z0-9_]; match the full `KF_VAR_` shape.
const VARIABLE_REFERENCE_NAME = /^KF_VAR_[A-Za-z0-9_]+$/;

/**
 * Returns true when `value` matches a pattern that strongly suggests it is a
 * raw secret. Used by set_field_value to reject LLM-proposed values that
 * smell like secrets — the LLM should use request_user_input instead.
 *
 * Detection layers (best-effort — key-based isSensitiveKey is the primary gate):
 *  1. Vendor-prefix regex patterns (Anthropic, OpenAI, Stripe, Slack, GitHub, …)
 *  2. High-entropy heuristic: 32+ char alphanumeric/base64 string above 3.5 bits/char
 *
 * Input is trimmed before matching so leading/trailing whitespace does not
 * defeat the anchored regexes.
 */
export function looksLikeSecret(value: string): boolean {
  return secretKind(value) !== null;
}

/** A regular expression keeps a place to go back to for each character of a run, and throws for one of 6 million. */
const LONGEST_RUN = 4_000_000;

/**
 * Whether a text holds a longer run, without a space or a quote, than the expressions here can read
 * (svc-968-02). Nobody reads such a text, so it is hidden as a whole where credentials are hidden.
 */
export function isTooLongToRead(text: string): boolean {
  let start = 0;
  for (let at = 0; text.length - start > LONGEST_RUN; at++) {
    if (at - start > LONGEST_RUN) return true;
    if (/[\s"']/.test(text.charAt(at))) start = at + 1;
  }
  return false;
}

/** Which layer of `looksLikeSecret` matches: a known form is certain, high entropy is a guess. */
const PATTERN_FAST_PREFIX =
  /^(?:sk[_-]|pk[_-]|Bearer\s|xox[baprs]-|gh[pousr]_|github_pat_|AKIA|ASIA|AIzaSy|rk_|whsec_|xapp-|gl(?:pat|dt|rt|cbt)-|ya29\.|GOCSPX-|SG\.|shp(?:at|ss|ca|pa)_|ATATT3x|lin_(?:api|oauth)_|(?:ntn|secret)_|pat-|pat[A-Za-z0-9]{14}\.|gsk_|hf_|r8_|npm_|dop_v1_|glsa_|xkeysib-|NRAK-|PMAK-|pplx-|dapi|.{3}8Q~)/i;

export function secretKind(value: string): 'pattern' | 'entropy' | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(INVISIBLE, '').trim();
  if (isTooLongToRead(trimmed)) return 'entropy';
  // O4 HIGH-1: a canonical UUID is an org-owned identifier, never a credential —
  // exempt it BEFORE the entropy check so a flowId/flowRunId is never redacted.
  if (CANONICAL_UUID.test(trimmed)) return null;
  // A KF_VAR_* variable reference is a pointer to a secret, never the secret — exempt
  // it BEFORE the entropy check so a long reference name is not mistaken for a raw
  // secret by deepScanForSecret (which would reject the blessed { variableName } form).
  if (VARIABLE_REFERENCE_NAME.test(trimmed)) return null;
  if (THREE_PARTS.test(trimmed) || (PATTERN_FAST_PREFIX.test(trimmed) && PATTERNS.some((rx) => rx.test(trimmed)))) return 'pattern';
  // High-entropy fallback: flag long, charset-narrow, high-entropy strings.
  if (trimmed.length >= ENTROPY_MIN_LENGTH && ENTROPY_CHARSET_RX.test(trimmed) && shannonEntropy(trimmed) >= ENTROPY_THRESHOLD) {
    return 'entropy';
  }
  return null;
}

/** Sentinel substituted for any secret-shaped leaf value found by deepScanForSecret. */
export const SECRET_REDACTION_SENTINEL = '[REDACTED]';

/**
 * Maximal run of secret-body characters: letters, digits, and the punctuation
 * that appears INSIDE real credentials (`+ / _ ~ . -`). Deliberately EXCLUDES
 * `=`, `:`, quotes, parentheses and whitespace so that key/value glue
 * (`token=sk_live_…`, `authorization:AKIA…`) and wrappers (`"sk-…"`, `(sk-ant-…)`)
 * are treated as boundaries and the secret core is isolated for testing. The
 * one-char lookahead-free anchor `[A-Za-z0-9]` at the start prevents a run from
 * beginning on a stray `.`/`-`. Minimum length 8 (1 + {7,}) — well below the
 * shortest value `looksLikeSecret` can match, so no real secret is skipped.
 */
const SECRET_CANDIDATE_RX = /[A-Za-z0-9][A-Za-z0-9+/_~.-]{7,}/g;

/**
 * secretpatter-1-2: explicit `Bearer `/`Authorization: Bearer ` marker in free-form
 * text. Group 1 is the marker prefix (preserved verbatim); group 2 is the token that
 * immediately follows. `redactSecretsFromText` splits on whitespace, so a SHORT
 * (<32-char) prefix-less opaque bearer token — e.g. `aB3xK9qLmZ2p` — fails both the
 * vendor PATTERNS and the 32-char entropy floor and would otherwise survive inline.
 * The marker is strong evidence the next token is a credential, so we redact it at a
 * LOWER bar (see looksLikeBearerToken). Long, high-entropy bearer tokens are already
 * caught by the general candidate scan; this only closes the short-token gap.
 */
const BEARER_CONTEXT_RX = /\b((?:Authorization:\s*)?Bearer\s+)(\S+)/gi;

/** What stands after the scheme of an address, also as JSON (once or twice) or a query writes it. */
const COLON = String.raw`(?::|%(?:25)?3a)`;
const SLASHES = String.raw`(?:(?:\\{0,4}/){2}|(?:\\{1,4}u002f){2}|(?:%(?:25)?2f){2})`;
const START = COLON + SLASHES;
/** A part of a password without blanks: one `@` ends it, or the next address. */
const WORD = `(?:(?!${START})[^\\s"@]){1,100}`;
/**
 * Whoever looks for places puts `\0` over a template. With an `@` in the path it is the port only behind what can be the
 * host of a web address: with a dot in it, a template itself, or `localhost`. Else a password goes on behind it (svc-1023-01).
 */
const TEMPLATE = String.raw`(?:(?<=https?${START}(?=[^\s/?#:"]{0,200}[.\0]|localhost:)[^\s/?#:"]{0,200}:)|(?!\0{1,100}[/?#][^\s"@]{0,200}@))\0{1,100}`;
/** A number, or a template, that ends there or before the path. */
const PORT = String.raw`(?:\d{1,5}|\{\{[^{}]{1,100}\}\}|\$\{[^{}]{1,100}\}|${TEMPLATE})(?:[\s/?#,;"'\\)\]}<>&|]|:\s|$)`;
/** Three words or more before what can only be a mail address, for its host has a dot, and no path follows. */
const SENTENCE = String.raw`(?<=https?${START}[^\s/?#:"]{0,200}:)${WORD}(?:\s{1,3}${WORD}){2,8}@[^\s/?#:@"'.]+\.[^\s/?#:@"']+(?:[\s"'?#@]|$)`;

/**
 * The password of an address or a connection string, in group 1. One that is not encoded can hold an `@`, a `/`, a `?` or a blank:
 * it ends at the last `@` before the host, but not at one of the next value in a list or in JSON. A number that
 * ends there or before the path is the port. A sentence after the address is no password: no word of one ends
 * with a comma or the like, and a web address with one goes on after the host. Linear in the length of the
 * text: each address is read once, and up to the next.
 */
const ADDRESS_PASSWORD_RX = new RegExp(
  String.raw`(?<=[a-z0-9]${START}(?!\[)[^\s/?#:"]{0,200}:)(?!${PORT})(?!${SENTENCE})` + String.raw`((?:(?:(?!${START})[^\s"@]|"(?![,:}\]\s]))+|${WORD}(?:(?<![,;.)\]}'>]) {1,3}${WORD}){1,8})(?:@[^\s/?#@"',;]+)*)(?=@)`,
  'gi',
);

/** The user name of a web address that has no password: many vendors take an API key there, and git a token. */
const ADDRESS_USER_RX = new RegExp(String.raw`(?<=https?${START})((?:[^\s/?#:"@\\%]|%(?!(?:25)?(?:3a|40|2f))){1,2000})(?=${COLON}?(?:@|%(?:25)?40))`, 'gi');

/**
 * The password of an address that was encoded as a whole, as in the query of another one. An encoded `/`, `?` or `#`
 * can be in it, up to the first encoded `@` (svc-1016-06); behind that it goes on only as far as there is none.
 */
const ENCODED_ADDRESS_PASSWORD_RX = new RegExp(
  String.raw`(?<=[a-z0-9]%(?:25)?3a(?:%(?:25)?2f){2}[^\s/?#:"&@%]{0,200}%(?:25)?3a)(?!\d{1,5}(?:%(?:25)?(?:2f|3f|23)|[\s"&]|$))` +
    String.raw`((?:(?!%(?:25)?40|%(?:25)?3a(?:%(?:25)?2f){2})[^\s"&@])+(?:%(?:25)?40(?:(?!%(?:25)?(?:2f|3f|23|40))[^\s"&@])+)*)(?=%(?:25)?40)`,
  'gi',
);

/** `user:password@tcp(host)`, the address of a database as Go writes it. */
const GO_DSN_PASSWORD_RX = /(?<=(?:^|[\s"'`=])[^\s:@/"'`=]{1,100}:)([^\s"]{1,200})(?=@(?:tcp|unix)\()/gi;

/** `jdbc:oracle:thin:user/password@host` */
const ORACLE_PASSWORD_RX = /(?<=\bjdbc:oracle:(?:thin|oci8?):[^\s/@"']{1,100}\/)([^\s@"']{1,200})(?=@)/gi;

/** What stands for a password in a documentation, as in `mongodb://user:pass@host`. */
const ADDRESS_PASSWORD_PLACEHOLDER = /^(?:pass|password|passwd|pwd|secret|<[^<>]*>|\$\{[^{}]*\}|\*+|x{3,})$/i;
const isAddressPassword = (password: string): boolean => !ADDRESS_PASSWORD_PLACEHOLDER.test(password);

/** The credentials inside an address, in group 1 of each form, and which of them are real. */
export const ADDRESS_CREDENTIALS: ReadonlyArray<[form: RegExp, holds: (value: string) => boolean]> = [
  [ADDRESS_PASSWORD_RX, isAddressPassword],
  [ENCODED_ADDRESS_PASSWORD_RX, isAddressPassword],
  [ADDRESS_USER_RX, looksLikeBearerToken],
  [GO_DSN_PASSWORD_RX, isAddressPassword],
  [ORACLE_PASSWORD_RX, isAddressPassword],
];

export const hideAddressCredentials = (text: string): string => ADDRESS_CREDENTIALS.reduce((rest, [form, holds]) => rest.replace(form, (value: string) => (holds(value) ? SECRET_REDACTION_SENTINEL : value)), text);

/** Trailing sentence/wrapper punctuation to peel off a captured bearer token so the
 *  secret core is tested in isolation and the punctuation is re-attached verbatim
 *  (`Bearer aB3xK9qLmZ2p.` → `Bearer [REDACTED].`). Deliberately EXCLUDES secret-body
 *  chars (`+ / = _ ~ -`) so a token legitimately ending in one is not truncated. */
const BEARER_TRAILING_PUNCT = `"'.,;:!?)]}`;

/** Split off the longest end of `text` made of `chars`. A regex anchored at `$` takes quadratic time on runs that are not at the end. */
export function splitTrailing(text: string, chars: string): [core: string, trailing: string] {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) end--;
  return [text.slice(0, end), text.slice(end)];
}

// Lower-bar thresholds for a token seen in an explicit Bearer/Authorization context.
const BEARER_TOKEN_MIN_LENGTH = 8; // below this, treat as noise (`Bearer v2`), never a token
const BEARER_TOKEN_LONG_LENGTH = 20; // an opaque run this long is token-shaped even without digits

/**
 * secretpatter-1-2: decide whether a token that appears right after an explicit
 * `Bearer `/`Authorization: Bearer ` marker is secret-SHAPED enough to redact. The
 * marker lets us drop below the standalone 32-char entropy floor WITHOUT over-redacting
 * ordinary prose after the word "Bearer" (`Bearer authentication required`, `Bearer
 * token expired`).
 *
 * Redact when the token is >= 8 chars AND is NOT a plain dictionary-style word —
 * specifically it must EITHER mix letters with digits (opaque tokens such as
 * `aB3xK9qLmZ2p`, `abc123XYZ_short`) OR be an unusually long (>= 20 char) run. A purely
 * lowercase word is NEVER a token (excluded up front), so `authentication`/`required`/
 * `credentials`/`token`/`internationalization` all stay intact; a short pure-alphabetic
 * word of any case (`Authorization`, `Bearer`) also stays intact (no digits, < 20 chars).
 */
export function looksLikeBearerToken(token: string): boolean {
  if (token.length < BEARER_TOKEN_MIN_LENGTH) return false;
  // A plain lowercase dictionary-style word is never a credential, at any length.
  if (/^[a-z]+$/.test(token)) return false;
  // Mixed alphanumeric (at least one digit and one letter) → opaque token.
  if (/\d/.test(token) && /[A-Za-z]/.test(token)) return true;
  // Unusually long opaque run (non-lowercase-word) → token.
  if (token.length >= BEARER_TOKEN_LONG_LENGTH) return true;
  return false;
}

/**
 * Scrubs secret-shaped tokens from a free-form text string. Unlike
 * `redactSecretsDeep` (which checks if the ENTIRE string is a secret),
 * this function locates secret-shaped substrings anywhere in the text and
 * replaces them with the sentinel. Useful for vendor-supplied error messages
 * that may echo a submitted credential inline (e.g. "invalid token AKIA…").
 *
 * SVC-SEC-151: matching is now surrounding-context-agnostic. The previous
 * whitespace-tokenize + anchored-`looksLikeSecret` approach let a secret survive
 * whenever it was quoted (`"sk-…"`), glued to a key (`token=sk_live_…`), or
 * adjacent to punctuation (`(sk-ant-…)`, `…abcdef.`) — the exact shapes vendor
 * error strings echo. We now extract maximal secret-body runs (SECRET_CANDIDATE_RX)
 * and test each core with `looksLikeSecret`, so wrappers/glue/punctuation are
 * preserved verbatim while the secret core is redacted. UUID / KF_VAR_* exemptions
 * still apply (via `looksLikeSecret`), so org identifiers in prose survive.
 *
 * svc-05-F3 / svc-06-F4: applied to `reason` in test_credentials.
 *
 * secretpatter-1-2: a FIRST pass redacts a short opaque token that follows an explicit
 * `Bearer `/`Authorization: Bearer ` marker (which the general candidate scan misses
 * because such tokens are < 32 chars and carry no vendor prefix), preserving the marker
 * and any trailing punctuation. Prose after "Bearer" (`Bearer authentication required`)
 * is left intact — see looksLikeBearerToken. The general candidate scan then runs for
 * everything else; the sentinel it produced (`[REDACTED]`) is inert to the second pass.
 */
export function redactSecretsFromText(text: string): string {
  if (typeof text !== 'string') return text;
  if (isTooLongToRead(text)) return SECRET_REDACTION_SENTINEL;
  const bearerScrubbed = hideAddressCredentials(text).replace(BEARER_CONTEXT_RX, (match: string, prefix: string, token: string) => {
    const [core, suffix] = splitTrailing(token, BEARER_TRAILING_PUNCT);
    return looksLikeBearerToken(core) ? prefix + SECRET_REDACTION_SENTINEL + suffix : match;
  });
  return bearerScrubbed.replace(SECRET_CANDIDATE_RX, (candidate) => {
    if (looksLikeSecret(candidate)) return SECRET_REDACTION_SENTINEL;
    // A trailing `.`/`-`/`~` is ambiguous — sentence punctuation vs. body char.
    // Peel it off and re-test the core so e.g. "…was sk_live_abc." (period-glued,
    // end of sentence) still redacts, re-attaching the stripped punctuation.
    const [core, trailing] = splitTrailing(candidate, '.~-');
    if (trailing && looksLikeSecret(core)) return SECRET_REDACTION_SENTINEL + trailing;
    return candidate;
  });
}

/** Maximum recursion depth for the walk functions. Guards against deeply-nested
 *  (or maliciously crafted) inputs causing stack overflow. */
const MAX_DEPTH = 64;

/**
 * Object types that must NOT be structurally rewritten (or Object.entries-walked)
 * by the deep functions: they carry no scannable string leaves and an
 * Object.entries copy would corrupt them (Date → {}, Buffer → indexed bytes, etc.).
 * They are treated as non-secret and returned by reference.
 *
 * A GENERIC class instance is deliberately NOT opaque — it is walked like a plain
 * object so a secret stored on an instance field cannot leak (the class-instance
 * leak fix). Only these well-known built-ins short-circuit.
 */
export function isOpaqueBuiltin(value: object): boolean {
  return value instanceof Date || value instanceof RegExp || (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
}

/**
 * Returns true if a leaf with the given key+value should be treated as a secret.
 * Redacts when:
 *  - the property key semantically names a credential (isSensitiveKey), OR
 *  - the string value matches a known secret pattern (looksLikeSecret).
 */
function isSecretLeaf(key: string | undefined, value: unknown): boolean {
  if (key !== undefined && isSensitiveKey(key)) return true;
  if (typeof value === 'string') return looksLikeSecret(value);
  return false;
}

/**
 * Recursively walks an arbitrary JSON-ish value and returns true if any leaf
 * is secret-shaped — either by value pattern (looksLikeSecret) or by property
 * key semantics (isSensitiveKey). Used as a defense-in-depth gate before
 * a tool-call argument object is streamed to the browser SSE channel or
 * persisted to the conversation DB.
 *
 * Cycle-safe via a visited set. Walks plain objects, arrays, AND generic class
 * instances (own-enumerable props) so a secret on an instance field is detected;
 * opaque built-ins (Date/RegExp/Buffer/typed-arrays) short-circuit to false.
 * Depth-capped at MAX_DEPTH to guard against stack overflow.
 *
 * svc-06-F3: On depth-cap, fails CLOSED (returns true — treats deeply-nested
 * content as suspicious) rather than the prior fail-open false. This prevents
 * adversarially-nested payloads from bypassing the secret gate.
 *
 * svc-04-F3 / secretpatter-1-1: `seen` here is a GLOBAL visited set — once an object
 * is scanned it is never revisited (there is deliberately no `seen.delete`, UNLIKE
 * redactSecretsDeep). A revisited DAG-shared subtree is therefore SUPPRESSED (returns
 * false on the second encounter), but that is SAFE under the boolean-OR semantics of a
 * scan: a clean subtree is clean from every path, and a secret-bearing subtree short-
 * circuits `true` on its FIRST visit — which propagates up and ends the whole scan
 * before any second path to that subtree is ever taken. So suppressing revisits can
 * never hide a secret (see the shared-subtree tests in the spec).
 */
export function deepScanForSecret(value: unknown, seen: WeakSet<object> = new WeakSet(), key?: string, depth = 0): boolean {
  // svc-06-F3: fail CLOSED on depth cap — treat over-nested content as suspicious.
  if (depth > MAX_DEPTH) return true;
  // Primitive leaf: check key + value together.
  if (typeof value !== 'object' || value === null) return isSecretLeaf(key, value);
  // secretpatter-1-1: `seen` is a GLOBAL visited set (no seen.delete here, unlike
  // redactSecretsDeep). Revisiting a shared/DAG object returns false — the subtree is
  // SUPPRESSED on the second encounter. That is safe because the scan is a boolean OR:
  // if this subtree held a secret, the FIRST visit already returned true and short-
  // circuited the entire scan before any other path could reach it here; if it did not,
  // false is the correct answer from every path. The set's job is thus twofold: break
  // true cycles (a back-edge re-enters with seen.has(value)===true) and skip redundant
  // re-walks of already-cleared shared subtrees.
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    // Arrays don't carry key context for individual elements.
    return value.some((v) => deepScanForSecret(v, seen, undefined, depth + 1));
  }
  // Opaque built-ins carry no scannable string leaves — treat as non-secret.
  if (isOpaqueBuiltin(value)) return false;
  // Plain objects AND generic class instances: walk own-enumerable props.
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (deepScanForSecret(v, seen, k, depth + 1)) return true;
  }
  return false;
}

/**
 * Returns a structurally-identical DEEP COPY of `value` with every secret-shaped
 * leaf replaced by `SECRET_REDACTION_SENTINEL`. A leaf is redacted when:
 *  - its property key is sensitive (isSensitiveKey), OR
 *  - its string value matches a known secret pattern (looksLikeSecret).
 *
 * The input is never mutated, so the caller can keep the original (real) object
 * for the actual tool dispatch while emitting/persisting the redacted copy.
 *
 * Traverses plain objects, arrays, primitives, AND generic class instances. A
 * class instance is walked like a plain object and FLATTENED to a plain redacted
 * copy — this closes the prior leak where a secret stored on an instance field was
 * returned by reference, unwalked, straight to SSE/DB. The flattening is safe here
 * because the redacted copy is only ever emitted/persisted, never re-dispatched as
 * the live object (the caller keeps the original for that). Opaque built-ins
 * (Date/RegExp/Buffer/typed-arrays) are returned by reference — they carry no
 * scannable string leaves and an Object.entries copy would corrupt them.
 * Depth-capped at MAX_DEPTH to guard against stack overflow.
 *
 * svc-06-F3: On depth-cap, returns the SENTINEL rather than the raw value — fail
 * closed so a deeply-nested secret does not slip through to SSE/DB.
 *
 * svc-04-F3: The visited set only breaks true back-edges (cycles). For DAG shared
 * references (same object reachable via multiple paths) the object is re-walked on
 * the second encounter so every occurrence is independently redacted. A
 * `redactedCache` (WeakMap) caches the redacted copy from the first walk and
 * returns it on revisit, ensuring each occurrence is clean without redundant work.
 */
export function redactSecretsDeep(value: unknown, seen: WeakSet<object> = new WeakSet(), key?: string, depth = 0, redactedCache: WeakMap<object, unknown> = new WeakMap()): unknown {
  // svc-06-F3: fail CLOSED on depth cap — replace with sentinel rather than
  // returning the potentially-secret raw value.
  if (depth > MAX_DEPTH) return SECRET_REDACTION_SENTINEL;
  // Primitive leaf: redact when key is sensitive or value looks like a secret.
  if (typeof value !== 'object' || value === null) {
    return isSecretLeaf(key, value) ? SECRET_REDACTION_SENTINEL : value;
  }
  // svc-04-F3: return cached redacted copy on revisit (DAG shared reference).
  // This ensures every occurrence of a shared sub-object is clean.
  if (redactedCache.has(value)) return redactedCache.get(value);
  // Cycle guard: if we are currently walking this object (true back-edge),
  // return sentinel to be safe.
  if (seen.has(value)) return SECRET_REDACTION_SENTINEL;
  seen.add(value);
  if (Array.isArray(value)) {
    const arr: unknown[] = value;
    const redacted = arr.map((v) => redactSecretsDeep(v, seen, undefined, depth + 1, redactedCache));
    seen.delete(value);
    redactedCache.set(value, redacted);
    return redacted;
  }
  if (isOpaqueBuiltin(value)) {
    // Date/RegExp/Buffer/typed-arrays: return verbatim (no string leaves to redact,
    // and a structural copy would corrupt them). See isOpaqueBuiltin.
    seen.delete(value);
    return value;
  }
  // Plain objects AND generic class instances fall through to the same walk. An
  // instance is flattened to a plain redacted copy so a secret field cannot leak.
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactSecretsDeep(v, seen, k, depth + 1, redactedCache);
  }
  seen.delete(value);
  redactedCache.set(value, out);
  return out;
}
