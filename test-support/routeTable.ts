import { RequestMethod } from '@nestjs/common';

/** One HTTP route as Nest would register it. */
export interface RouteEntry {
  controller: abstract new (...args: never[]) => unknown;
  handlerName: string;
  handler: (...args: unknown[]) => unknown;
  method: string;
  /** Always starts with '/', e.g. `/organizations/:orgId/flows/:flowId/runs`. */
  path: string;
}

type Ctor = abstract new (...args: never[]) => unknown;

function asPaths(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  return list.map((p) => (typeof p === 'string' ? p : ''));
}

function join(prefix: string, path: string): string {
  const joined = [prefix, path]
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter((p) => p.length > 0)
    .join('/');
  return `/${joined}`;
}

async function collectControllers(entry: unknown, seen: Set<unknown>, out: Set<Ctor>): Promise<void> {
  const resolved: unknown = await entry;
  if (resolved === null || resolved === undefined || seen.has(resolved)) return;
  seen.add(resolved);
  if (typeof resolved === 'object') {
    const dyn = resolved as { module?: unknown; imports?: unknown[]; controllers?: Ctor[]; forwardRef?: () => unknown };
    if (dyn.forwardRef) return collectControllers(dyn.forwardRef(), seen, out);
    for (const c of dyn.controllers ?? []) out.add(c);
    for (const i of dyn.imports ?? []) await collectControllers(i, seen, out);
    return collectControllers(dyn.module, seen, out);
  }
  if (typeof resolved !== 'function') return;
  for (const c of (Reflect.getMetadata('controllers', resolved) as Ctor[] | undefined) ?? []) out.add(c);
  for (const i of (Reflect.getMetadata('imports', resolved) as unknown[] | undefined) ?? []) await collectControllers(i, seen, out);
}

/**
 * The route table of a module tree, read from the same metadata Nest registers
 * routes from. Nothing is instantiated, so it needs no Postgres or Redis. Use
 * it to assert a rule over EVERY route, so that a new route cannot be missed.
 */
export async function collectRoutes(rootModule: unknown): Promise<RouteEntry[]> {
  const controllers = new Set<Ctor>();
  await collectControllers(rootModule, new Set(), controllers);
  const routes: RouteEntry[] = [];
  for (const controller of controllers) {
    const prefixes = asPaths(Reflect.getMetadata('path', controller));
    const seenNames = new Set<string>();
    for (let proto = controller.prototype as object | null; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto) as object | null) {
      for (const handlerName of Object.getOwnPropertyNames(proto)) {
        if (handlerName === 'constructor' || seenNames.has(handlerName)) continue;
        seenNames.add(handlerName);
        const handler: unknown = Object.getOwnPropertyDescriptor(proto, handlerName)?.value;
        if (typeof handler !== 'function') continue;
        const method = Reflect.getMetadata('method', handler) as RequestMethod | undefined;
        if (method === undefined) continue;
        for (const prefix of prefixes) {
          for (const path of asPaths(Reflect.getMetadata('path', handler))) {
            routes.push({ controller, handlerName, handler: handler as RouteEntry['handler'], method: RequestMethod[method], path: join(prefix, path) });
          }
        }
      }
    }
  }
  return routes;
}

/** The guards of a route: those of its controller and its own. */
export function guardsOf({ controller, handler }: RouteEntry): unknown[] {
  return [controller, handler].flatMap((target) => (Reflect.getMetadata('__guards__', target) as unknown[] | undefined) ?? []);
}

/** What Nest injects into a class, by constructor or by property. */
function injectedInto(target: object): unknown[] {
  const read = <T>(key: string): T[] => (Reflect.getMetadata(key, target) as T[] | undefined) ?? [];
  const named = [...read<{ param: unknown }>('self:paramtypes').map((p) => p.param), ...read<{ type: unknown }>('self:properties_metadata').map((p) => p.type)];
  return [...read<unknown>('design:paramtypes'), ...named.map((token) => (token as { forwardRef?: () => unknown } | null)?.forwardRef?.() ?? token)];
}

/**
 * Whether a class is given `provider`, itself or through what it is given. Read
 * from the same metadata as the routes, so it finds what a route CAN do whatever
 * the route is called. It cannot see through a factory, a string token or ModuleRef.
 */
export function isGiven(target: unknown, provider: unknown, seen = new Set<unknown>()): boolean {
  if (target === provider) return true;
  if (typeof target !== 'function' || seen.has(target)) return false;
  seen.add(target);
  return injectedInto(target).some((dependency) => isGiven(dependency, provider, seen));
}
