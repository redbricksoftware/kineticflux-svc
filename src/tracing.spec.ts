import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** In a process of its own: Jest has a module loader of its own, which the hook does not reach. */
async function start(OTEL_ENABLED: string): Promise<{ patched: boolean; names: string[] }> {
  const script = `
    const { NestFactory } = await import('@nestjs/core');
    const names = Object.keys(await import('@kineticflux/shared-dto'));
    console.log(JSON.stringify({ patched: '__wrapped' in Object.getPrototypeOf(NestFactory).create, names }));
    process.exit(0);`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', '@swc-node/register/esm-register', '--import', './src/instrument.ts', '--input-type=module', '-e', script], {
    env: { ...process.env, NODE_OPTIONS: '', OTEL_ENABLED, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9' },
  });
  return JSON.parse(stdout) as { patched: boolean; names: string[] };
}

it('telemetry reaches NestJS, which is ESM only, and leaves the exports of our own packages alone', async () => {
  const [on, off] = await Promise.all([start('true'), start('false')]);
  expect([on.patched, off.patched]).toEqual([true, false]);
  expect(on.names).toEqual(off.names);
}, 60_000);
