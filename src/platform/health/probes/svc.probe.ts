import { Injectable } from '@nestjs/common';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';

@Injectable()
export class SvcProbe implements HealthProbe {
  readonly id = 'svc';
  readonly kind = 'service' as const;
  readonly displayName = 'svc';
  async probe(): Promise<ProbeResult> {
    const port = process.env.PORT ?? '3000';
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(4_500) });
      return res.ok ? { status: 'up' } : { status: 'down', errorSummary: `http ${res.status}` };
    } catch (err) {
      return { status: 'down', errorSummary: (err as Error).message.slice(0, 200) };
    }
  }
}
