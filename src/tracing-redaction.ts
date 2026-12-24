import type { NodeSDKConfiguration } from '@opentelemetry/sdk-node';

type SpanExporter = NodeSDKConfiguration['traceExporter'];
export type ReadableSpan = Parameters<SpanExporter['export']>[0][number];

/** Where the instrumentations put a URL, by the current and the earlier names. */
const WHOLE_URL = ['url.full', 'http.url'];
const PART_OF_URL = ['url.path', 'url.query', 'http.target'];
const ERROR_TEXT = ['exception.message', 'exception.stacktrace', 'http.error_message'];
/** Values can stand in the text of a query, above all in one that a customer wrote. */
const QUERY_TEXT = ['db.statement', 'db.query.text'];

/**
 * Some vendors take the key in the path or the query (Telegram, SerpAPI, AdRoll), and
 * error texts quote URLs and credentials. So a span leaves with the origin of a URL only,
 * and with the type of an error only; its text is in the run, where secrets are removed.
 * Done at the exporter, so that it holds for every instrumentation.
 */
export function withoutSecrets(exporter: SpanExporter): SpanExporter {
  return {
    export: (spans, done) => exporter.export(spans.map(cleaned), done),
    shutdown: () => exporter.shutdown(),
    forceFlush: () => exporter.forceFlush?.() ?? Promise.resolve(),
  };
}

function cleaned(span: ReadableSpan): ReadableSpan {
  // A span is an instance with getters, so it is shadowed rather than copied.
  return Object.create(span, {
    attributes: { value: cleanedAttributes(span.attributes), enumerable: true },
    events: { value: span.events.map((e) => ({ ...e, attributes: cleanedAttributes(e.attributes ?? {}) })), enumerable: true },
    status: { value: { code: span.status.code }, enumerable: true },
  }) as ReadableSpan;
}

function cleanedAttributes(attributes: ReadableSpan['attributes']): ReadableSpan['attributes'] {
  const out = { ...attributes };
  for (const key of [...PART_OF_URL, ...ERROR_TEXT, ...QUERY_TEXT]) delete out[key];
  for (const key of WHOLE_URL) {
    const url = out[key];
    if (url !== undefined) out[key] = (typeof url === 'string' && URL.parse(url)?.origin) || '';
  }
  return out;
}
