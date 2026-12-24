/** runner-224-02: attributes that only some instrumentations set, cleaned at the exporter. */
import { withoutSecrets, type ReadableSpan } from './tracing-redaction.js';

function exported(attributes: Record<string, string>): ReadableSpan {
  const sent: ReadableSpan[] = [];
  const exporter = { export: (spans: ReadableSpan[]) => sent.push(...spans), shutdown: () => Promise.resolve() };
  const span = { name: 's', attributes, events: [], status: { code: 2, message: 'KEY' } };
  withoutSecrets(exporter).export([span as never], () => {});
  return sent[0];
}

describe('withoutSecrets (runner-224-02)', () => {
  it.each(['http.error_message', 'db.statement', 'db.query.text', 'url.path', 'url.query', 'http.target'])('%s does not leave', (key) => {
    expect(exported({ [key]: 'text with KEY', 'server.address': 'h' }).attributes).toEqual({ 'server.address': 'h' });
  });

  it.each(['url.full', 'http.url'])('%s leaves as the origin, without a login', (key) => {
    expect(exported({ [key]: 'https://user:KEY@api.test/botKEY/x?k=KEY#KEY' }).attributes).toEqual({ [key]: 'https://api.test' });
    expect(exported({ [key]: 'KEY is no address' }).attributes).toEqual({ [key]: '' });
  });

  it('http.route stays: it is the pattern of the path, without a value', () => {
    expect(exported({ 'http.route': '/webhooks/:token', 'url.path': '/webhooks/KEY' }).attributes).toEqual({ 'http.route': '/webhooks/:token' });
  });

  it('keeps the name and the code of the status, not its text', () => {
    const span = exported({});
    expect([span.name, span.status]).toEqual(['s', { code: 2 }]);
  });
});
