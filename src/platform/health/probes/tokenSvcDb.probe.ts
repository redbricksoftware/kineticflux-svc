import { Injectable } from '@nestjs/common';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

@Injectable()
export class TokenSvcDbProbe implements HealthProbe {
  readonly id = 'token-svc-db';
  readonly kind = 'store' as const;
  readonly displayName = 'Postgres (token-svc)';
  async probe(): Promise<ProbeResult> {
    const base = process.env.TOKEN_SVC_BASE_URL;
    if (!base) return { status: 'unknown', errorSummary: 'TOKEN_SVC_BASE_URL not set' };
    try {
      const res = await fetch(`${base.replace(/\/$/, '')}/readyz`, { signal: AbortSignal.timeout(4_500) });
      if (res.ok) return { status: 'up' };
      const text = await res.text().catch(() => '');
      return { status: 'down', errorSummary: cleanAndCut(text, 200) || `http ${res.status}` };
    } catch (err) {
      return { status: 'down', errorSummary: cleanAndCut((err as Error).message, 200) };
    }
  }
}
