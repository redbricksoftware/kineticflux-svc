import { billableCompute } from './billableCompute.js';

/** Seconds of each attempt; negative: lost by the platform. */
const charged = (...seconds: number[]) => billableCompute(seconds.map((s, i) => ({ attempt: i + 1, ms: Math.abs(s) * 1000, ...(s < 0 && { lost: true }) })))! / 1000;

describe('billableCompute (D44)', () => {
  it('charges the longest of the first three attempts, once', () => {
    expect(charged(10)).toBe(10);
    expect(charged(10, 60, 5)).toBe(60);
  });

  it('charges every attempt from the fourth on in full', () => {
    expect(charged(10, 60, 5, 7, 90)).toBe(60 + 7 + 90);
  });

  it('neither charges nor counts an attempt that the platform lost', () => {
    expect(charged(10, -300, 60, 5)).toBe(60);
    expect(charged(10, -300, 60, 5, 7)).toBe(60 + 7);
    expect(charged(-300)).toBe(0);
  });

  it('knows no amount before an attempt has ended', () => {
    expect(billableCompute([{ attempt: 1 }])).toBeNull();
    expect(billableCompute([])).toBeNull();
    expect(billableCompute(null)).toBeNull();
  });
});
