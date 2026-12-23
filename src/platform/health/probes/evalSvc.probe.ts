import { Injectable } from '@nestjs/common';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

@Injectable()
export class EvalSvcProbe implements HealthProbe {
  readonly id = 'eval-svc';
  readonly kind = 'service' as const;
  readonly displayName = 'eval-svc';
  async probe(): Promise<ProbeResult> {
    const base = process.env.EVAL_SVC_BASE_URL;
    if (!base) return { status: 'unknown', errorSummary: 'EVAL_SVC_BASE_URL not set' };
    try {
      const res = await fetch(`${base.replace(/\/$/, '')}/readyz`, { signal: AbortSignal.timeout(4_500) });
      return res.ok ? { status: 'up' } : { status: 'down', errorSummary: `http ${res.status}` };
    } catch (err) {
      return { status: 'down', errorSummary: cleanAndCut((err as Error).message, 200) };
    }
  }
}
