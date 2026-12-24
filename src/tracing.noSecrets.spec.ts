/** runner-224-02: what leaves svc as traces, with the real start of telemetry, a real server and a real collector. */
import { spawn } from 'node:child_process';
import { startOtelCollector } from '../test-support/otelCollector.js';

const KEYS = { path: 'path-key-7012345678', query: 'query-key-8f7e6d', error: 'error-key-1a2b3c', statement: 'statement-key-5d6e7f', log: 'log-key-9d8c7b', operation: 'operation-key-4e5f' };

const PROGRAM = `
  const { default: express } = await import('express');
  const { request } = await import('node:http');
  const { context, logs, metrics, propagation, trace } = await import('@opentelemetry/api');
  const app = express();
  // The baggage of whoever called us goes to no vendor.
  app.get('/webhooks/:token', (req, res) => (req.headers.baggage ? process.exit(3) : res.json({})));
  const server = await new Promise((up) => { const s = app.listen(0, '127.0.0.1', () => up(s)); });
  const url = 'http://127.0.0.1:' + server.address().port + '/webhooks/${KEYS.path}?api_key=${KEYS.query}';
  const ofCaller = propagation.setBaggage(context.active(), propagation.createBaggage({ caller: { value: 'x' } }));
  await context.with(ofCaller, async () => (await fetch(url)).text());
  await new Promise((done) => request(url, (r) => r.resume().on('end', done)).end());
  metrics.getMeter('t').createHistogram('db.client.operation.duration').record(1, { 'db.operation.name': '/*${KEYS.operation}*/', 'db.namespace': 'shop-db' });
  logs.getLogger('t').emit({ body: '${KEYS.log}' });
  const span = trace.getTracer('t').startSpan('own.work');
  span.setAttribute('db.statement', "SELECT '${KEYS.statement}'");
  span.recordException(new Error('refused ${KEYS.error}'));
  span.setStatus({ code: 2, message: 'refused ${KEYS.error}' });
  span.end();
  server.closeAllConnections();
  server.close();
  setTimeout(() => process.exit(0), 3_000);
  process.kill(process.pid, 'SIGTERM');`;

it('no key of an address, a query or an error text leaves, but the route and the server do', async () => {
  const collector = await startOtelCollector();
  try {
    const child = spawn(process.execPath, ['--import', '@swc-node/register/esm-register', '--import', './src/instrument.ts', '--input-type=module', '-e', PROGRAM], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', OTEL_ENABLED: 'true', OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc', OTEL_NODE_RESOURCE_DETECTORS: 'none', OTEL_EXPORTER_OTLP_ENDPOINT: collector.url },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let errors = '';
    child.stderr.on('data', (d) => (errors += String(d)));
    const code = await new Promise((done) => child.once('close', done));
    expect({ code, errors }).toMatchObject({ code: 0 });
  } finally {
    collector.stop();
  }
  for (const known of ['own.work', 'http.route', '/webhooks/:token', '127.0.0.1', 'shop-db']) expect(collector.sent()).toContain(known);
  for (const key of Object.values(KEYS)) expect(collector.sent()).not.toContain(key);
}, 60_000);
