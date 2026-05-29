import { Injectable } from '@nestjs/common';
import type { HealthProbe } from './healthProbe.interface.js';

@Injectable()
export class HealthProbeRegistry {
  private readonly probes: HealthProbe[];
  private readonly index: Map<string, HealthProbe>;

  constructor(probes: HealthProbe[]) {
    this.probes = probes;
    this.index = new Map();
    for (const p of probes) {
      if (this.index.has(p.id)) throw new Error(`HealthProbeRegistry: duplicate probe id "${p.id}"`);
      this.index.set(p.id, p);
    }
  }

  all(): readonly HealthProbe[] {
    return this.probes;
  }
  byId(id: string): HealthProbe | undefined {
    return this.index.get(id);
  }
}
