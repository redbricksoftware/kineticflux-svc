/**
 * Counts how often every @Cron / @Interval / @Timeout handler of the real
 * AppModule gets registered (svc-084-01).
 *
 * Nest 11 keys dynamic modules by object reference, so every
 * `ScheduleModule.forRoot()` call in the graph is a separate module with its own
 * ScheduleExplorer, and each explorer registers every handler of the whole
 * application. Fifteen feature modules used to call it, so each job ran fifteen
 * times per tick. A provider listed in two modules has the same effect.
 *
 * Nest's own scanner builds the module graph here without creating a single
 * provider, so no Postgres or Redis is needed (see app.module.di.spec.ts).
 */
import { ApplicationConfig, NestContainer } from '@nestjs/core';
import { GraphInspector } from '@nestjs/core/inspector/graph-inspector.js';
import { MetadataScanner } from '@nestjs/core/metadata-scanner.js';
import { DependenciesScanner } from '@nestjs/core/scanner.js';
import { ScheduleModule } from '@nestjs/schedule';
import { AppModule } from './app.module.js';

/** Set by @Cron, @Interval and @Timeout on the decorated method. */
const SCHEDULER_TYPE = 'SCHEDULER_TYPE';

describe('scheduled jobs of the real AppModule', () => {
  it('registers every scheduled handler exactly once', async () => {
    const config = new ApplicationConfig();
    const container = new NestContainer(config);
    const metadataScanner = new MetadataScanner();
    await new DependenciesScanner(container, metadataScanner, new GraphInspector(container), config).scan(AppModule);

    const modules = [...container.getModules().values()];
    const explorers = modules.filter((m) => m.metatype === ScheduleModule).length;

    const registrations: Record<string, number> = {};
    for (const mod of modules) {
      for (const wrapper of [...mod.providers.values(), ...mod.controllers.values()]) {
        const metatype = wrapper.metatype as { name: string; prototype?: object } | null;
        // Factories, values and Nest's own per-module entries carry no handler.
        if (!metatype?.prototype || wrapper.inject) continue;
        const prototype = metatype.prototype as Record<string, unknown>;
        for (const method of metadataScanner.getAllMethodNames(prototype)) {
          if (Reflect.getMetadata(SCHEDULER_TYPE, prototype[method] as object) === undefined) continue;
          const handler = `${metatype.name}.${method}`;
          registrations[handler] = (registrations[handler] ?? 0) + explorers;
        }
      }
    }

    // Non-vacuous: the scan reached the handlers of unrelated feature modules.
    expect(Object.keys(registrations).length).toBeGreaterThan(20);
    expect(registrations).toHaveProperty(['HealthPollerService.tick']);
    expect(Object.entries(registrations).filter(([, count]) => count !== 1)).toEqual([]);
  }, 60_000);
});
