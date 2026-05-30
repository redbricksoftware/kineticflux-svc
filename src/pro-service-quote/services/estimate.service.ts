import { Injectable } from '@nestjs/common';

export const DEFAULT_MINUTES_LOW = 30;
export const DEFAULT_MINUTES_HIGH = 60;

export interface MinutesAggregate {
  low: number;
  high: number;
  breakdown: { type: string; minutesLow: number; minutesHigh: number }[];
}

@Injectable()
export class EstimateService {
  aggregateMinutes(nodes: unknown[], overrides: Map<string, { low: number; high: number }>): MinutesAggregate {
    const perType = new Map<string, { low: number; high: number }>();
    for (const node of nodes ?? []) {
      if (!node || typeof node !== 'object') continue;
      const data = (node as Record<string, unknown>).data;
      if (!data || typeof data !== 'object') continue;
      const type = (data as Record<string, unknown>).type;
      if (typeof type !== 'string' || !type) continue;
      const m = overrides.get(type) ?? { low: DEFAULT_MINUTES_LOW, high: DEFAULT_MINUTES_HIGH };
      const acc = perType.get(type) ?? { low: 0, high: 0 };
      perType.set(type, { low: acc.low + m.low, high: acc.high + m.high });
    }
    let low = 0;
    let high = 0;
    const breakdown: MinutesAggregate['breakdown'] = [];
    for (const [type, sum] of [...perType.entries()].sort()) {
      low += sum.low;
      high += sum.high;
      breakdown.push({ type, minutesLow: sum.low, minutesHigh: sum.high });
    }
    return { low, high, breakdown };
  }

  computeCost(minutes: number, ratePerHour: string | null): string | null {
    if (ratePerHour === null) return null;
    const cost = (minutes / 60) * parseFloat(ratePerHour);
    return cost.toFixed(2);
  }
}
