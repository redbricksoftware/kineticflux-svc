import { BadRequestException } from '@nestjs/common';
import type { PostAdminUsageDTO } from '@redbricksoftware/token-svc-sdk/types';
import { catalogProviderOf } from '../catalogProvider.js';

/** Who paid the vendor for a call. There is no default: token-svc charges whatever it is not told to waive. */
export type UsagePayer =
  /** The key of the organization or of a user. The tier is only named when the run went through one. */
  | { source: 'BYO'; tierKey?: string; tierVersion?: string }
  /** The platform, which keeps the cost. */
  | { source: 'PLATFORM_COST_CENTER' }
  /** The platform, for the bundled assistant. */
  | { source: 'ASSISTANT' }
  /** Nobody knows any more. The key may have been the organization's own, so it is not charged. */
  | { source: 'UNKNOWN' }
  /** The platform, for the organization. */
  | { source: 'PLATFORM' }
  /** The platform, through a tier. */
  | { source: 'KF_TIER'; tierKey: string; tierVersion: string };

type Charge = { billable: true } | { billable: false; waivedReason: string };

/** The only place that decides what is charged. A new source does not compile without its line here. */
const CHARGE_OF: Readonly<Record<UsagePayer['source'], Charge>> = {
  BYO: { billable: false, waivedReason: 'BYO' },
  PLATFORM_COST_CENTER: { billable: false, waivedReason: 'PLATFORM_COST_CENTER' },
  ASSISTANT: { billable: false, waivedReason: 'ASSISTANT' },
  UNKNOWN: { billable: false, waivedReason: 'UNKNOWN_SOURCE' },
  PLATFORM: { billable: true },
  KF_TIER: { billable: true },
};

/**
 * One LLM call as svc records, queues and keeps it. `toAdminUsageBody` makes the body for
 * token-svc from it, at the moment of sending. The key is what makes a repetition add nothing.
 */
export type UsageRecord = Omit<PostAdminUsageDTO, 'billable' | 'waivedReason' | 'rateCardSlug' | 'idempotencyKey'> & { idempotencyKey: string; payer: UsagePayer };

const isText = (value: unknown): boolean => typeof value === 'string' && value.length > 0;

/** For what comes back from a queue or a table. */
export function isUsagePayer(value: unknown): value is UsagePayer {
  if (typeof value !== 'object' || value === null) return false;
  const { source, tierKey, tierVersion } = value as Record<string, unknown>;
  if (typeof source !== 'string' || !Object.hasOwn(CHARGE_OF, source)) return false;
  return source !== 'KF_TIER' || (isText(tierKey) && isText(tierVersion));
}

/** The payer of a stored step. A row can lack its source, and a tier without its name cannot be charged. */
export function payerOfRow({ providerSource, tierKey, tierVersion }: { providerSource: string | null; tierKey: string | null; tierVersion: string | null }): UsagePayer {
  if (providerSource === 'KF_TIER' && tierKey && tierVersion) return { source: 'KF_TIER', tierKey, tierVersion };
  if (providerSource === 'BYO') return { source: 'BYO', ...(tierKey && { tierKey }), ...(tierVersion && { tierVersion }) };
  return { source: 'UNKNOWN' };
}

/**
 * The body of `POST /v1/admin/usage`. The source and the tier go into the metadata, where
 * reports can group by them.
 *
 * A record without a valid payer is refused like a 400 of token-svc: its sender keeps it as
 * rejected and does not send it again.
 */
export function toAdminUsageBody(record: UsageRecord): PostAdminUsageDTO {
  const { payer, metadata, llm, ...usage } = record;
  if (!isUsagePayer(payer)) throw new BadRequestException(`usage ${record.idempotencyKey} does not say who paid for the call`);
  const { source, ...tier } = payer;
  return { ...usage, llm: catalogProviderOf(llm), ...CHARGE_OF[source], metadata: { ...metadata, providerSource: source, ...tier } };
}
