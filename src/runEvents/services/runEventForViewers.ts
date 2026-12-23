import { redactSecrets } from '@kineticflux/runner/engine';
import type { VertexContentBlockEvent } from '@kineticflux/shared-dto';
import { hideSecretsInValue } from '../../assist/tools/mutation/config-secrets.js';
import { maskKfTierUsageIdentity } from './kfTierUsageMasking.js';

/** The parts of a content block that hold what a tool received and gave. */
const TOOL_DATA = ['toolInput', 'output', 'payload'] as const;

/**
 * An event of a run as it is sent to those who watch it. One stream serves them all, those who may
 * edit the flow and those who may only read it, so a credential that its name gives away is hidden
 * from everybody (svc-941-01). `redactSecrets` finds only those with the form of one.
 */
export function runEventForViewers(rawPayload: string): string {
  const payload = maskKfTierUsageIdentity(redactSecrets(rawPayload));
  if (!payload.includes('"vertex-content-block"')) return payload;
  const event = JSON.parse(payload) as Partial<VertexContentBlockEvent>;
  if (event.type !== 'vertex-content-block' || !event.block) return payload;
  const block = event.block as unknown as Record<string, unknown>;
  const hidden = TOOL_DATA.filter((part) => part in block).map((part) => [part, hideSecretsInValue(block[part])] as const);
  return hidden.length === 0 ? payload : JSON.stringify({ ...event, block: { ...block, ...Object.fromEntries(hidden) } });
}
