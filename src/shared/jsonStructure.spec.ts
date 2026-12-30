import { JsonStructureCounter } from './jsonStructure.js';

const count = (text: string, size = Infinity): [number, number] => {
  const counter = new JsonStructureCounter();
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length; at += Math.min(size, bytes.length)) counter.add(bytes.subarray(at, at + size));
  return [counter.outside, counter.inside];
};

describe('JsonStructureCounter', () => {
  it('counts what stands around values, and that inside of texts for itself', () => {
    expect(count('{"a":[1,2,{}]}')).toEqual([6, 0]);
    expect(count('{"a":"[1,{}"}')).toEqual([2, 3]);
    expect(count(String.raw`["\"[","\u005b"]`)).toEqual([2, 2]);
  });

  it('counts objects and lists apart', () => {
    const counter = new JsonStructureCounter();
    counter.add(Buffer.from('{"a":[1,2,{}],"b":"[{"}'));
    expect([counter.outside, counter.containers]).toEqual([8, 3]);
  });

  it('counts the same however the text is cut', () => {
    const text = String.raw`{"a\\":"x\"[,\u005b","ü":[[],[]]}`;
    for (let size = 1; size < 12; size++) expect(count(text, size)).toEqual(count(text));
  });

  it('starts anew after a line whose text was not closed', () => {
    expect(count('{"a\n[[[')).toEqual([4, 0]);
  });
});
