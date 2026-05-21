import type { HealthStatus } from '@kineticflux/shared-dto/dist/platform/platformHealthTransition.entity';
import type { HealthEntityKind } from '@kineticflux/shared-dto/dist/platform/healthEntitySnapshot.dto';

export interface ProbeResult {
  // 'unknown' means the probe could not be performed (e.g., its required
  // configuration is unset). It is distinct from 'down' which means the
  // probe ran and the target failed to respond. The healthState writer
  // never emits a transition row when status is 'unknown' — the underlying
  // entity disallows to_status='unknown'.
  status: 'up' | 'down' | 'unknown';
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
