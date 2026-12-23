import { allFree, billableCompute } from './billableCompute.js';

type Seconds = number | [ms: number, kept: number] | { free: number } | { lost: number };
const charged = (...attempts: Seconds[]) =>
  billableCompute(
    attempts.map((a, i) => {
      const attempt = i + 1;
      if (typeof a === 'number') return { attempt, ms: a * 1000 };
      if (Array.isArray(a)) return { attempt, ms: a[0] * 1000, kept: a[1] * 1000 };
      return 'free' in a ? { attempt, ms: a.free * 1000, lost: true, free: true } : { attempt, ms: a.lost * 1000, lost: true };
    }),
  )! / 1000;

describe('billableCompute (D44)', () => {
  it('charges the longest of the first three attempts, once, when they start over', () => {
    expect(charged(10)).toBe(10);
    expect(charged(10, 60, 5)).toBe(60);
  });

  it('charges all work that was kept, and of what was repeated only the longest (D98)', () => {
    expect(charged([60, 60], [60, 60], 60)).toBe(180);
    expect(charged([65, 60], 60)).toBe(120);
    expect(charged([301, 1], 300, 300)).toBe(301);
    expect(charged([20, 10], [50, 10], 5)).toBe(20 + 40);
  });

  it('charges every attempt from the fourth on in full', () => {
    expect(charged(10, 60, 5, 7, 90)).toBe(60 + 7 + 90);
    expect(charged([10, 10], 60, 5, [7, 3], 90)).toBe(10 + 60 + 7 + 90);
  });

  it('neither charges nor counts an attempt that is free, and counts a lost one that is not (D96)', () => {
    expect(charged(10, { free: 300 }, 60, 5)).toBe(60);
    expect(charged(10, { free: 300 }, 60, 5, 7)).toBe(60 + 7);
    expect(charged({ free: 300 })).toBe(0);
    expect(charged(10, { lost: 300 }, 60, 5)).toBe(300 + 5);
  });

  it('counts of a loss beyond the allowance only the part that is beyond it (D117)', () => {
    const over = (ms: number, overAllowance: number) => ({ attempt: 1, ms, lost: true, overAllowance });
    expect(billableCompute([over(3000, 1000)])).toBe(1000);
    expect(billableCompute([over(3000, 3000), { attempt: 2, ms: 2000 }])).toBe(3000);
    expect(billableCompute([over(3000, 1000), { attempt: 2, ms: 2000 }])).toBe(2000);
    expect(allFree([over(3000, 1000)])).toBe(false);
  });

  it('knows no amount before an attempt has ended', () => {
    expect(billableCompute([{ attempt: 1 }])).toBeNull();
    expect(billableCompute([])).toBeNull();
    expect(billableCompute(null)).toBeNull();
  });
});
