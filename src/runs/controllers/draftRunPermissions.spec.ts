import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../../app.module.js';
import { PERMISSIONS_ALL_KEY } from '../../auth/decorators/permissions.decorator.js';
import { collectRoutes } from '../../../test-support/routeTable.js';

/**
 * svc-094-01, ruling D13: running one step, or part of a flow, runs the DRAFT
 * graph, and running one step also lets the caller replace its settings while
 * its stored connection stays. That takes FLOW_EDIT as well as FLOW_EXECUTE.
 * Read from the real route table, so a new route of this kind is covered.
 */
it('every route that runs part of a flow requires FLOW_EXECUTE and FLOW_EDIT', async () => {
  const routes = (await collectRoutes(AppModule)).filter((r) => r.method === 'POST' && /\/flows\/:flowId\/(vertices\/.*runs?|runs\/partial.*)$/.test(r.path));
  expect(routes.map((r) => r.path).sort()).toEqual(expect.arrayContaining(['/organizations/:orgId/flows/:flowId/runs/partial', '/organizations/:orgId/flows/:flowId/vertices/:vertexId/runs']));
  for (const route of routes) {
    const all = new Reflector().getAllAndOverride<PermissionENUM[] | undefined>(PERMISSIONS_ALL_KEY, [route.handler, route.controller]);
    expect({ path: route.path, all: [...(all ?? [])].sort() }).toEqual({ path: route.path, all: [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_EXECUTE] });
  }
});
