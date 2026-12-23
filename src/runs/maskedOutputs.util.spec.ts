import { withValidMasks } from './maskedOutputs.util.js';

describe('withValidMasks (svc-998-04)', () => {
  const outputs = { a: { v: 1 }, b: { v: 2 } };

  it('leaves a result without masks, and a good list, as they are', () => {
    expect(withValidMasks({ outputs })).toEqual({ outputs });
    const good = { outputs, maskedOutputs: [{ vertexId: 'a', mayRepeat: true }] };
    expect(withValidMasks({ ...good, maskedOutputs: [{ ...good.maskedOutputs[0], more: 'x' }] })).toEqual(good);
  });

  it.each([[{ x: 1 }], [[null]], ['a'], [null], [[{ vertexId: 'a' }]], [[{ vertexId: 1, mayRepeat: true }]], [[{ vertexId: 'a', mayRepeat: true }, 'b']]])('takes every output for masked when the list is %j', (maskedOutputs) => {
    expect(withValidMasks({ outputs, maskedOutputs })).toEqual({
      outputs,
      maskedOutputs: [
        { vertexId: 'a', mayRepeat: false },
        { vertexId: 'b', mayRepeat: false },
      ],
    });
  });

  it('can do without outputs', () => {
    expect(withValidMasks({ maskedOutputs: 5 })).toEqual({ maskedOutputs: [] });
  });
});
