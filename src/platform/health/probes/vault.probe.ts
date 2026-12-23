import { Injectable, Logger } from '@nestjs/common';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

@Injectable()
export class VaultProbe implements HealthProbe {
  readonly id = 'vault';
  readonly kind = 'store' as const;
  readonly displayName = 'Vault';
  private readonly log = new Logger('VaultProbe');
  async probe(): Promise<ProbeResult> {
    const base = process.env.VAULT_ADDR;
    if (!base) return { status: 'down', errorSummary: 'VAULT_ADDR not set' };
    try {
      const res = await fetch(`${base.replace(/\/$/, '')}/v1/sys/health`, { signal: AbortSignal.timeout(4_500) });
      // 200 = active, 429 = standby, 472 = DR secondary, 473 = perf standby, 503 = sealed/uninit
      if (res.status === 200 || res.status === 429) return { status: 'up', detail: { httpStatus: res.status } };
      return { status: 'down', errorSummary: `vault http ${res.status}`, detail: { httpStatus: res.status } };
    } catch (err) {
      return { status: 'down', errorSummary: cleanAndCut((err as Error).message, 200) };
    }
  }
}
