import { SECRET_REDACTION_SENTINEL } from '../../assist/tools/mutation/secret-pattern-detector.js';

/** Shorter values are words and numbers of any text. */
const MIN_QUERY_VALUE = 4;
/** A part of the path that is long enough to be a token. */
const MIN_PATH_PART = 8;

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
const inHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** As a receiver or its framework writes it: into a page, a JSON text or another address. */
const formsOf = (text: string): string[] => [text, decoded(text)].flatMap((form) => [form, inHtml(form), inHtml(form).replace(/'/g, '&#39;'), form.replaceAll('/', '\\/'), encodeURIComponent(form)]);

/**
 * `text` without the address of a webhook, whose path or query often is all that a caller needs to know. A
 * receiver repeats it in its answer: "Cannot POST /hooks/abc", for example. The host stays. (svc-122-05)
 */
export function hideWebhookAddress(text: string, webhookUrl: string): string {
  const url = URL.parse(webhookUrl);
  if (!url) return text.replaceAll(webhookUrl, SECRET_REDACTION_SENTINEL);
  const values = [
    ...url.search
      .slice(1)
      .split('&')
      .map((pair) => pair.slice(pair.indexOf('=') + 1)),
    url.username,
    url.password,
  ].filter((value) => value.length >= MIN_QUERY_VALUE);
  const parts = url.pathname.split('/').filter((part) => part.length >= MIN_PATH_PART);
  const asEntered = webhookUrl.replace(/^[^:]*:\/\/[^/?#]*/, '');
  const paths = [asEntered, url.pathname + url.search, url.pathname, url.pathname.replace(/\/$/, ''), url.search].filter((path) => path.length > 1);
  const known = new Set([webhookUrl, url.href, ...paths, ...values, ...parts].flatMap(formsOf));
  return [...known].sort((a, b) => b.length - a.length).reduce((rest, form) => rest.replaceAll(form, SECRET_REDACTION_SENTINEL), text);
}
