import type { BuiltinSecretStore } from '../../../secretRefs/builtin/builtinSecretStore.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';

export class BuiltinSecretStoreProbe implements HealthProbe {
  readonly id = 'secret-store';
  readonly kind = 'store' as const;
  readonly displayName = 'Secret store (built in)';
  constructor(private readonly store: Pick<BuiltinSecretStore, 'check'>) {}
  async probe(): Promise<ProbeResult> {
    try {
      await this.store.check();
      return { status: 'up' };
    } catch (err) {
      return { status: 'down', errorSummary: cleanAndCut((err as Error).message, 200) };
    }
  }
}
