import { Logger } from '@nestjs/common';
import { KFMetrics } from '../shared/metrics/kfMetrics.js';

/**
 * Call whenever a cost estimate falls back to $0 because CostCalculatorService
 * (backed by PricingCacheService) has no rate for `modelId` — an uncatalogued
 * model, or a pricing refresh that never ran. Previously every call site
 * degraded to '0'/'0.000000' with nothing logged or counted, which is how a
 * real Assist turn recorded costUsd=0.000000 with no alertable signal
 * anywhere (see the Assist zero-cost metering-miss finding). WARNs (loud,
 * alertable) and increments `kf.cost.pricing_miss_total`, labelled by call
 * site and model, so a stuck cache or an unrecognized model shows up in both
 * logs and metrics instead of silently reporting/billing $0.
 *
 * `site` is one of the fixed call-site names (`assist_turn`,
 * `assist_turn_estimate`, `assist_title`, `flow_diagnosis_estimate`) — keep it
 * a small closed set so the metric label stays bounded.
 */
export function recordPricingMiss(logger: Logger, site: string, modelId: string): void {
  logger.warn(`pricing miss at site=${site}: modelId=${modelId} not in the pricing cache — cost recorded as $0`);
  KFMetrics.costPricingMiss.add(1, { site, model: modelId });
}
