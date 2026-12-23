import { Injectable } from '@nestjs/common';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

@Injectable()
export class TokenSvcProbe implements HealthProbe {
  readonly id = 'token-svc';
  readonly kind = 'service' as const;
  readonly displayName = 'token-svc';
  async probe(): Promise<ProbeResult> {
    const base = process.env.TOKEN_SVC_BASE_URL;
    if (!base) return { status: 'unknown', errorSummary: 'TOKEN_SVC_BASE_URL not set' };
    try {
      const res = await fetch(`${base.replace(/\/$/, '')}/healthz`, { signal: AbortSignal.timeout(4_500) });
      return res.ok ? { status: 'up' } : { status: 'down', errorSummary: `http ${res.status}` };
    } catch (err) {
      return { status: 'down', errorSummary: cleanAndCut((err as Error).message, 200) };
    }
  }
}
