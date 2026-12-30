import { Pieces } from './pieces.js';

const bytesOf = (length: number): Buffer => Buffer.from(Array.from({ length }, (_, i) => i % 251));

describe('Pieces', () => {
  it.each([[[1]], [[1023]], [[1024]], [[60_000]], [[1, 1024, 1023, 5000, 3, 700, 4096]]])('gives back what came, in its order (pieces of %j bytes)', (sizes) => {
    const all = bytesOf(100_000);
    const pieces = new Pieces();
    for (let at = 0, i = 0; at < all.length; i++) {
      const size = sizes[i % sizes.length];
      pieces.add(all.subarray(at, at + size));
      at += size;
    }
    expect(pieces.bytes).toBe(all.length);
    expect(pieces.whole().equals(all)).toBe(true);
  });

  it('keeps few objects for many small pieces', () => {
    const pieces = new Pieces();
    for (let i = 0; i < 100_000; i++) pieces.add(Buffer.from([1]));
    expect(pieces.count).toBeLessThan(50);
  });

  it('gives nothing for nothing', () => {
    expect(new Pieces().whole()).toHaveLength(0);
  });
});
