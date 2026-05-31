import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Native ESM has no __dirname; derive it from import.meta.url.
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Guards that the cron-driven partition services are registered as providers in
 * PlatformModule. PartitionArchivalService carried an @Cron but was never added
 * to the module's providers, so its monthly archival job never ran (H18).
 *
 * We assert against the module SOURCE rather than importing PlatformModule:
 * the module transitively imports `@kineticflux/runner` (ESM), which Jest's
 * CJS transform cannot load (pre-existing, out-of-Lane-S blocker). A textual
 * structural check is blocker-free and still fails loudly if the provider is
 * dropped from the providers array again.
 */
describe('PlatformModule providers (structural)', () => {
  const moduleSource = readFileSync(join(__dirname, 'platform.module.ts'), 'utf8');

  // Narrow to the providers: [ ... ] block so an import line alone can't satisfy it.
  const providersBlock = moduleSource.slice(moduleSource.indexOf('providers: ['), moduleSource.indexOf('controllers: ['));

  it('registers PartitionArchivalService in the providers array (its @Cron only fires when registered)', () => {
    expect(providersBlock).toContain('PartitionArchivalService');
  });

  it('still registers PartitionMaintenanceService alongside it', () => {
    expect(providersBlock).toContain('PartitionMaintenanceService');
  });

  it('imports PartitionArchivalService from its service module', () => {
    expect(moduleSource).toContain("import { PartitionArchivalService } from './services/partitionArchival.service.js'");
  });
});
