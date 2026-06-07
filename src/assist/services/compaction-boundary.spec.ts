import { computeCompactionBoundary } from './compaction-boundary.js';
import { AssistMessageRoleENUM } from '@kineticflux/shared-dto';
import type { AssistMessage } from '../entities/assist-message.entity.js';

const U = AssistMessageRoleENUM.USER;
const A = AssistMessageRoleENUM.ASSISTANT;
const T = AssistMessageRoleENUM.TOOL;
const m = (id: string, role: AssistMessageRoleENUM): AssistMessage => ({ id, role }) as AssistMessage;

describe('computeCompactionBoundary', () => {
  it('folds nothing when the window is <= keepRecent', () => {
    const w = [m('1', U), m('2', A)];
    expect(computeCompactionBoundary(w, 4)).toEqual({ toFold: [], kept: w });
  });

  it('keeps the last keepRecent when the boundary already lands on a USER row', () => {
    const w = [m('1', U), m('2', A), m('3', U), m('4', A), m('5', U), m('6', A)]; // i = 6-2 = 4 → row '5' is USER
    const { toFold, kept } = computeCompactionBoundary(w, 2);
    expect(toFold.map((r) => r.id)).toEqual(['1', '2', '3', '4']);
    expect(kept.map((r) => r.id)).toEqual(['5', '6']);
    expect(kept[0].role).toBe(U);
  });

  it('snaps FORWARD to the next USER row when the initial boundary lands mid-turn', () => {
    const w = [m('1', U), m('2', A), m('3', U), m('4', A), m('5a', A), m('6', U), m('7', A)]; // i=4 → '5a' ASSISTANT → snap to '6'
    const { toFold, kept } = computeCompactionBoundary(w, 3);
    expect(kept[0].role).toBe(U);
    expect(kept.map((r) => r.id)).toEqual(['6', '7']);
    expect(toFold.map((r) => r.id)).toEqual(['1', '2', '3', '4', '5a']);
  });

  it('never starts the kept window on a TOOL row (orphan tool_use guard)', () => {
    const w = [m('1', U), m('2', A), m('3', T), m('4', U), m('5', A)]; // i = 5-3 = 2 → '3' TOOL → snap to '4'
    const { kept } = computeCompactionBoundary(w, 3);
    expect(kept[0].role).toBe(U);
    expect(kept.map((r) => r.id)).toEqual(['4', '5']);
  });

  it('folds nothing when no USER row exists at/after the initial boundary (degenerate safety net)', () => {
    const w = [m('1', U), m('2', A), m('3', T), m('4', A)]; // i = 4-1 = 3 → 'A', none after → degenerate
    const { toFold, kept } = computeCompactionBoundary(w, 1);
    expect(toFold).toEqual([]);
    expect(kept).toBe(w);
  });
});
