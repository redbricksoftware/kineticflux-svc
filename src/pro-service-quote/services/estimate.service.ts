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
      // ASMISC-13: the kineticflux flow graph stores the component kind under
      // node.data.componentId (see canvas-summary.service / set-field-value.tool
      // / component-assist.service), NOT node.data.type — `type` is ReactFlow's
      // node-renderer classification. Reading `.type` made every component fall
      // back to the default minutes, so the breakdown bore no relation to the
      // actual flow complexity.
      const componentId = (data as Record<string, unknown>).componentId;
      if (typeof componentId !== 'string' || !componentId) continue;
      const m = overrides.get(componentId) ?? { low: DEFAULT_MINUTES_LOW, high: DEFAULT_MINUTES_HIGH };
      const acc = perType.get(componentId) ?? { low: 0, high: 0 };
      perType.set(componentId, { low: acc.low + m.low, high: acc.high + m.high });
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
