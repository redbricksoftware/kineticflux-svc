import { redactSecrets } from '@kineticflux/shared-dto/engine-helpers';
import { hideSecretsInValue } from '../../assist/tools/mutation/config-secrets.js';
import { hideInAnswer } from '../../shared/hideInAnswer.js';
import { hideInError } from '../../shared/hideInError.js';
import { maskKfTierUsageIdentity } from './kfTierUsageMasking.js';

type Hide = (value: unknown) => unknown;
const byName: Hide = (value) => hideSecretsInValue(value);

/** What a step received, gave or said, by its place in an event, or in the block of a content event. The same rules as in the answers of the API (`flowSecretsForReaders.ts`). */
const IN_EVENT: Record<string, Hide> = { error: hideInError, message: hideInError, meta: byName };
const IN_BLOCK: Record<string, Hide> = { toolInput: byName, output: byName, payload: byName, message: hideInError, text: (text) => (typeof text === 'string' ? hideInAnswer(text) : text) };

const hideParts = (from: Record<string, unknown>, rules: Record<string, Hide>): Record<string, unknown> => Object.fromEntries(Object.entries(from).map(([name, value]) => [name, Object.hasOwn(rules, name) ? rules[name](value) : value]));

/**
 * An event of a run as it is sent to those who watch it. One stream serves them all, those who may
 * edit the flow and those who may only read it, so a credential that its name gives away is hidden
 * from everybody (svc-941-01, svc-955-03). `redactSecrets` finds only those with the form of one.
 */
export function runEventForViewers(rawPayload: string): string {
  const payload = maskKfTierUsageIdentity(redactSecrets(rawPayload));
  if (!/"(?:error|message|meta|block)":/.test(payload)) return payload;
  const event = JSON.parse(payload) as Record<string, unknown>;
  const { block } = event;
  const hidden = hideParts(event, IN_EVENT);
  if (typeof block === 'object' && block !== null) hidden.block = hideParts(block as Record<string, unknown>, IN_BLOCK);
  return JSON.stringify(hidden);
}
