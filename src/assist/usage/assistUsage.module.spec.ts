/**
 * ASSIST-PLATFORM-COST-CENTER — the module-graph invariant that makes site 5b
 * possible at all.
 *
 * `AssistUsageRecorder` used to be provided by `AssistModule`. The community-
 * template moderation screen lives in `TemplatesModule`, and `AssistModule`
 * imports `TemplatesModule` — so reaching the recorder the obvious way would
 * have closed a cycle. The recorder was therefore extracted into
 * `AssistUsageModule`, whose ONLY import is `TokenSvcModule`.
 *
 * That "only import" is the whole load-bearing property, and it is the kind
 * that erodes silently: the next person who needs one more thing in the
 * recorder adds an import here, Nest resolves it fine in the unit tests, and
 * the cycle only surfaces as an `undefined` dependency when the real app boots.
 * These assertions read Nest's own `@Module` metadata rather than instantiating
 * anything, so they are fast enough to run everywhere and specific enough to
 * name what broke.
 */
import 'reflect-metadata';
import { AssistUsageModule } from './assistUsage.module.js';
import { AssistUsageRecorder } from './assistUsageRecorder.service.js';
import { TokenSvcModule } from '../../token-svc/token-svc.module.js';
import { TemplatesModule } from '../../templates/templates.module.js';

const meta = (mod: unknown, key: 'imports' | 'exports' | 'providers'): unknown[] => (Reflect.getMetadata(key, mod as object) as unknown[] | undefined) ?? [];

describe('AssistUsageModule — the cycle-free metering module', () => {
  it('provides and exports the recorder, so any module can import it for metering alone', () => {
    expect(meta(AssistUsageModule, 'providers')).toContain(AssistUsageRecorder);
    expect(meta(AssistUsageModule, 'exports')).toContain(AssistUsageRecorder);
  });

  /**
   * The invariant. `TokenSvcModule` imports neither AssistModule,
   * AssistConfigModule nor TemplatesModule, so nothing reachable from here
   * points back into a module that imports this one.
   *
   * If this test fails, do NOT relax it. The dependency you were about to add
   * belongs at the call site — that is what the module's doc comment means by
   * "keep it that way".
   */
  it('imports TokenSvcModule and nothing else', () => {
    expect(meta(AssistUsageModule, 'imports')).toEqual([TokenSvcModule]);
  });

  it('TemplatesModule reaches the recorder through THIS module, not through AssistModule', () => {
    const imports = meta(TemplatesModule, 'imports');
    expect(imports).toContain(AssistUsageModule);
    // Importing AssistModule here is the cycle: AssistModule already imports
    // TemplatesModule. Nest would either fail to resolve or silently inject
    // undefined depending on evaluation order — a metering call that throws
    // TypeError inside a `finally`, which is the worst place for it.
    const importNames = imports.map((m) => (typeof m === 'function' ? m.name : String(m)));
    expect(importNames).not.toContain('AssistModule');
  });
});
