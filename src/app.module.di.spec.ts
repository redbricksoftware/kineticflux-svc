/**
 * Module DI-contract gate.
 *
 * WHY THIS EXISTS
 *
 * Nest resolves the DI graph for the WHOLE application at boot, so a provider
 * that injects a token its module never registered does not merely break that
 * one route — `AppModule` fails to instantiate and the process cannot start.
 * Two incidents landed exactly that shape:
 *
 *   - RES-SVC-12r added `@InjectRepository(FlowRun)` (the PRIMARY connection) to
 *     internal controllers whose modules registered FlowRun on `'read'` only.
 *     Every unit spec stayed green: they construct controllers directly and
 *     never build the module graph.
 *   - the platform-admin modules incident, where a module used RoleMembership
 *     without `forFeature`-ing it.
 *
 * Nest reports only the FIRST unresolvable dependency, so these surface one at
 * a time — the second stays invisible until the first is fixed. This gate
 * reports ALL of them at once.
 *
 * WHY METADATA RATHER THAN `Test.createTestingModule(...).compile()`
 *
 * The compile approach was tried first and rejected on evidence, not taste.
 * `compile()` INSTANTIATES providers, and svc's factories open real connections
 * (four TypeORM DataSources, ~21 ioredis clients, the BullMQ queues), so it
 * needs live Postgres and Redis — which the unit tier deliberately does not
 * have (see jest.config.cjs). Stubbing the DataSources and mocking
 * ioredis/bullmq removed the I/O, but the compile then stalled with only 21 of
 * 59 modules initialized and no error surfaced, and `moduleRef.close()` hangs
 * separately because shutdown hooks wait on drains that never arrive against
 * stubs. A gate that hangs is worse than no gate.
 *
 * This reads the same metadata Nest resolves against. `@InjectRepository` IS
 * `@Inject(getRepositoryToken(entity, connection))`, which lands in
 * `self:paramtypes` as a plain string token (`FlowRunRepository`,
 * `read_FlowRunRepository`), and `TypeOrmModule.forFeature` contributes those
 * same tokens as its DynamicModule providers. Comparing the two sets per module
 * is exactly the rule that was violated — no I/O, milliseconds to run, and it
 * names every offending (module, consumer, token) triple instead of just the
 * first.
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = fileURLToPath(new URL('.', import.meta.url));

/** Nest metadata keys (mirrors @nestjs/common's constants). */
const IMPORTS = 'imports';
const CONTROLLERS = 'controllers';
const PROVIDERS = 'providers';
const EXPORTS = 'exports';
const SELF_PARAMTYPES = 'self:paramtypes';

type Ctor = abstract new (...args: never[]) => unknown;

interface DynamicModuleLike {
  module?: Ctor;
  providers?: Array<{ provide?: unknown } | Ctor>;
  exports?: unknown[];
  imports?: unknown[];
}

function isClass(value: unknown): value is Ctor {
  return typeof value === 'function';
}

function meta(target: unknown, key: string): unknown[] {
  if (!isClass(target)) return [];
  const value: unknown = Reflect.getMetadata(key, target);
  return Array.isArray(value) ? value : [];
}

/** Repository tokens are the only ones this gate reasons about. */
function isRepositoryToken(token: unknown): token is string {
  return typeof token === 'string' && token.endsWith('Repository');
}

/** Every `*.module.ts` under src/. */
function findModuleFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) findModuleFiles(full, out);
    else if (entry.endsWith('.module.ts')) out.push(full);
  }
  return out;
}

/** Repository tokens one import entry makes available to the importing module. */
function tokensFromImport(entry: unknown, seen: Set<unknown>): Set<string> {
  const tokens = new Set<string>();
  if (entry === null || entry === undefined || seen.has(entry)) return tokens;
  seen.add(entry);

  if (!isClass(entry) && typeof entry === 'object') {
    // A DynamicModule — `TypeOrmModule.forFeature([...], conn)` is this shape.
    const dyn = entry as DynamicModuleLike;
    for (const p of dyn.providers ?? []) {
      const provide = (p as { provide?: unknown }).provide;
      if (isRepositoryToken(provide)) tokens.add(provide);
    }
    for (const e of dyn.exports ?? []) if (isRepositoryToken(e)) tokens.add(e);
    for (const nested of dyn.imports ?? []) for (const t of tokensFromImport(nested, seen)) tokens.add(t);
    return tokens;
  }

  // A module CLASS hands on whatever it exports. `exports: [TypeOrmModule]` is
  // the idiom for "re-export the repositories I imported", so in that case
  // everything its own imports provide becomes available to the importer too.
  const exported = meta(entry, EXPORTS);
  for (const e of exported) if (isRepositoryToken(e)) tokens.add(e);
  if (exported.some((e) => isClass(e) && e.name === 'TypeOrmModule')) {
    for (const nested of meta(entry, IMPORTS)) for (const t of tokensFromImport(nested, seen)) tokens.add(t);
  }
  return tokens;
}

describe('Nest module DI contract', () => {
  it('every module registers the repository tokens its own providers and controllers inject', async () => {
    const files = findModuleFiles(SRC_DIR);
    // Guard against a broken walk silently passing with nothing to check.
    expect(files.length).toBeGreaterThan(20);

    const offences: string[] = [];
    let modulesChecked = 0;
    let tokensChecked = 0;

    for (const file of files) {
      const mod = (await import(file)) as Record<string, unknown>;

      for (const exported of Object.values(mod)) {
        // A @Module() class always carries the `imports` key, even when empty.
        if (!isClass(exported) || Reflect.getMetadata(IMPORTS, exported) === undefined) continue;
        modulesChecked++;

        const available = new Set<string>();
        for (const entry of meta(exported, IMPORTS)) {
          for (const t of tokensFromImport(entry, new Set())) available.add(t);
        }

        for (const consumer of [...meta(exported, CONTROLLERS), ...meta(exported, PROVIDERS)]) {
          // Only plain class providers declare constructor injections here;
          // `useFactory` entries carry deps in `inject`, which Nest resolves the
          // same way but which no incident has involved.
          if (!isClass(consumer)) continue;
          const params = Reflect.getMetadata(SELF_PARAMTYPES, consumer) as Array<{ param?: unknown }> | undefined;
          for (const p of params ?? []) {
            if (!isRepositoryToken(p?.param)) continue;
            tokensChecked++;
            if (!available.has(p.param)) {
              offences.push(`${exported.name}: ${consumer.name} injects '${p.param}' but no TypeOrmModule.forFeature in its imports provides it`);
            }
          }
        }
      }
    }

    // Non-vacuous: the sweep must actually have walked modules and seen tokens.
    expect(modulesChecked).toBeGreaterThan(20);
    expect(tokensChecked).toBeGreaterThan(50);

    expect(offences).toEqual([]);
  }, 60_000);
});
