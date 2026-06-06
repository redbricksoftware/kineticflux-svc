import { resolveAutonomyCaps, DEFAULT_AUTONOMY_CAPS } from './assist-autonomy-caps.js';
describe('autonomy caps', () => {
  it('exposes resolved defaults', () => {
    expect(resolveAutonomyCaps()).toEqual(DEFAULT_AUTONOMY_CAPS);
    expect(DEFAULT_AUTONOMY_CAPS.maxSelfDrivenRuns).toBe(3);
  });
});
