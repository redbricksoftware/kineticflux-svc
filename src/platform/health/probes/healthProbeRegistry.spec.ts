import { HealthProbeRegistry } from './healthProbeRegistry.js';
import type { HealthProbe } from './healthProbe.interface.js';

function fakeProbe(id: string): HealthProbe {
  return { id, kind: 'service', displayName: id, probe: () => Promise.resolve({ status: 'up' }) };
}

describe('HealthProbeRegistry', () => {
  it('registers and lists probes in insertion order', () => {
    const r = new HealthProbeRegistry([fakeProbe('a'), fakeProbe('b')]);
    expect(r.all().map((p) => p.id)).toEqual(['a', 'b']);
  });

  it('rejects duplicate ids at construction', () => {
    expect(() => new HealthProbeRegistry([fakeProbe('a'), fakeProbe('a')])).toThrow(/duplicate.*a/i);
  });

  it('looks up by id', () => {
    const r = new HealthProbeRegistry([fakeProbe('a')]);
    expect(r.byId('a')?.id).toBe('a');
    expect(r.byId('missing')).toBeUndefined();
  });
});
