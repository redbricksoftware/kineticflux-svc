/**
 * ESM fixture loaded via --import into the runner worker process.
 * Registers an 'echo' component into the runner's defaultRegistry.
 *
 * IMPORTANT: Must import from the same runner dist path that the spawned CLI
 * uses, not from '@integrationbuilder/runner' (which resolves to svc's own
 * node_modules copy — a different module instance).  RUNNER_DIST_DIR is set
 * by spawnWorker.ts before spawning the child process.
 */
import { z } from 'zod';
import { resolve } from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';

const runnerDistDir = process.env.RUNNER_DIST_DIR;
if (!runnerDistDir) {
  throw new Error('RUNNER_DIST_DIR env var is required for echoComponent.mjs');
}

// Dynamic import from the runner's own dist to share the same module instance.
const { Component, defaultRegistry } = await import(
  pathToFileURL(resolve(runnerDistDir, 'engine/component-registry.js')).href
).then(async (reg) => {
  const engine = await import(pathToFileURL(resolve(runnerDistDir, 'engine/index.js')).href);
  return engine;
});

class EchoComponent extends Component {
  static displayName = 'Echo';
  static description = 'Pass-through';
  static category = 'utility';
  static icon = 'arrow-right';
  static inputs = [{ name: 'value', type: 'string' }];
  static outputs = [{ name: 'value', type: 'string' }];
  static inputSchema = z.object({ value: z.string() });
  static outputSchema = z.object({ value: z.string() });

  async build(ctx) {
    return { value: ctx.inputs.value };
  }
}

if (!defaultRegistry.has('echo')) {
  defaultRegistry.register('echo', EchoComponent);
}
