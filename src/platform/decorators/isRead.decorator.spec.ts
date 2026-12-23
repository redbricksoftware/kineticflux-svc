import { RequestMethod } from '@nestjs/common';
import { ApplicationConfig, NestContainer } from '@nestjs/core';
import { GraphInspector } from '@nestjs/core/inspector/graph-inspector.js';
import { MetadataScanner } from '@nestjs/core/metadata-scanner.js';
import { DependenciesScanner } from '@nestjs/core/scanner.js';
import { AppModule } from '../../app.module.js';
import { IS_READ_KEY } from './isRead.decorator.js';

describe('the routes that @IsRead() takes out of the guard for impersonation (svc-979-02)', () => {
  it('are these, and no other one of the real AppModule', async () => {
    const config = new ApplicationConfig();
    const container = new NestContainer(config);
    const metadataScanner = new MetadataScanner();
    // Builds no provider, so no database is needed (see app.module.schedule.spec.ts).
    await new DependenciesScanner(container, metadataScanner, new GraphInspector(container), config).scan(AppModule);

    const marked = new Set<string>();
    let writes = 0;
    for (const { controllers } of container.getModules().values()) {
      for (const { metatype } of controllers.values()) {
        const { name, prototype } = metatype as { name: string; prototype: Record<string, object> };
        for (const method of metadataScanner.getAllMethodNames(prototype)) {
          const handler = prototype[method];
          const verb = Reflect.getMetadata('method', handler) as RequestMethod | undefined;
          if (verb === undefined) continue;
          if (verb !== RequestMethod.GET) writes++;
          if (Reflect.hasMetadata(IS_READ_KEY, handler)) marked.add(`${RequestMethod[verb]} ${name}.${method}`);
        }
      }
    }

    expect(writes).toBeGreaterThan(100);
    // Before you add one: whoever impersonates calls it without a reason. Of the call there is a `platform.impersonation.viewed` row, as of any read, but none of a write with its reason.
    // It must start, send, spend and store nothing, also not on the way (a refreshed token is a write).
    expect([...marked]).toEqual(['POST ComponentController.invokeLoadOptions']);
  }, 60_000);
});
