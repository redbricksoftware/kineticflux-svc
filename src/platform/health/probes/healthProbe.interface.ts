import type { HealthStatus } from '@kineticflux/shared-dto/dist/platform/platformHealthTransition.entity';
import type { HealthEntityKind } from '@kineticflux/shared-dto/dist/platform/healthEntitySnapshot.dto';

export interface ProbeResult {
  status: 'up' | 'down';
  errorSummary?: string;
  detail?: Record<string, unknown>;
}

export interface HealthProbe {
  readonly id: string;
  readonly kind: HealthEntityKind;
  readonly displayName: string;
  probe(): Promise<ProbeResult>;
}

export type { HealthStatus, HealthEntityKind };
