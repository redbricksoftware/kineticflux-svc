import { MAX_LIVE_EVENT_BYTES as LIMIT, runEventForLiveView } from './runEventForLiveView.js';
import { runEventForViewers } from './runEventForViewers.js';

type Content = Record<string, unknown>;
const show = (event: object): string => {
  const raw = JSON.stringify(event);
  return runEventForLiveView(raw, JSON.parse(raw) as object);
};
const eventOf = (block: Content) => ({ type: 'vertex-content-block', category: 'content', runId: 'r1', vertexId: 'v1', ts: 't', block });
/** The block as a viewer gets it. Whatever goes in, no more than the limit comes out. */
const blockOf = (block: Content): Content => {
  const shown = show(eventOf(block));
  expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(LIMIT);
  expect(JSON.parse(shown)).toMatchObject({ type: 'vertex-content-block', runId: 'r1', vertexId: 'v1', ts: 't' });
  return (JSON.parse(shown) as { block: Content }).block;
};
const logOf = (log: Content): Content => {
  const shown = show({ type: 'log', runId: 'r1', vertexId: 'v1', level: 'info', ts: 1, ...log });
  expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(LIMIT);
  return JSON.parse(shown) as Content;
};
const kb = (n: number, of = 'x '): string => of.repeat((n * 1024) / of.length);

describe('runEventForLiveView (runner-255-01)', () => {
  it('leaves what fits as `runEventForViewers` gives it, to the byte', () => {
    const event = eventOf({ type: 'tool-result', toolCallId: 'c', output: { password: 'hunter2 and more', text: '' } });
    event.block.output = { password: 'hunter2 and more', text: 'y'.repeat(LIMIT - JSON.stringify(event).length) };
    const raw = JSON.stringify(event);
    expect(raw).toHaveLength(LIMIT);
    expect(show(event)).toBe(runEventForViewers(raw));
    // Written with escapes it is larger than it is.
    const escaped = JSON.stringify(eventOf({ type: 'text-delta', text: '#'.repeat(60_000) })).replaceAll('#', '\\u0061');
    expect(escaped.length).toBeGreaterThan(LIMIT);
    expect(runEventForLiveView(escaped, JSON.parse(escaped) as object)).not.toContain('shortened');
  });

  it('a table has its first rows, everything small beside it, and the original size', () => {
    const rows = Array.from({ length: 20_000 }, (_, id) => ({ id, name: `customer ${id}` }));
    const block = { type: 'tool-result', toolCallId: 'c1', output: { rows, total: 20_000 }, durationMs: 12 };
    const { output, ...rest } = blockOf(block) as { output: { rows: unknown[]; total: number } };
    expect(rest).toEqual({ type: 'tool-result', toolCallId: 'c1', durationMs: 12, shortened: { originalBytes: Buffer.byteLength(JSON.stringify(eventOf(block))) } });
    expect(output.total).toBe(20_000);
    expect(output.rows.length).toBeGreaterThan(5_000);
    expect(output.rows).toEqual(rows.slice(0, output.rows.length));
  });

  it.each([
    ['tool-use', 'toolInput'],
    ['tool-result', 'output'],
    ['custom', 'payload'],
    ['error', 'message'],
    ['text-delta', 'text'],
  ])('%s: a text in %s that is too long gives way to its size', (type, field) => {
    expect(blockOf({ type, [field]: kb(300) })).toEqual({ type, [field]: '[300 KB, too long for the live view]', shortened: { originalBytes: expect.any(Number) as unknown } });
  });

  it('counts the fields together, and every one of them', () => {
    expect(blockOf({ type: 'tool-use', toolName: kb(1_024), toolInput: { a: kb(200), b: kb(200), c: 'short' } })).toMatchObject({
      toolName: '[1024 KB, too long for the live view]',
      toolInput: { a: kb(200), b: '[200 KB, too long for the live view]', c: 'short' },
    });
    expect(logOf({ message: kb(200), meta: { a: kb(100) } })).toMatchObject({ message: '[200 KB, too long for the live view]', meta: { a: kb(100) }, shortened: { originalBytes: expect.any(Number) as unknown } });
  });

  it('counts characters as they are sent: with their escapes, and in bytes', () => {
    for (const character of ['\u0001', '"', '\u{1F600}', 'é']) expect(blockOf({ type: 'text-delta', text: character.repeat(LIMIT / 2 - 50) }).text).toMatch(/too long/);
  });

  it('a long name, a missing value and a value without room do not take the others with them, and the order stays', () => {
    const { meta } = logOf({ message: 'done', meta: { z: 1, [kb(300)]: 1, body: kb(300), none: undefined, nothing: null, a: [kb(300), 2], b: false } });
    expect(Object.entries(meta as Content)).toEqual([
      ['z', 1],
      ['body', '[300 KB, too long for the live view]'],
      ['nothing', null],
      ['a', ['[300 KB, too long for the live view]']],
      ['b', false],
    ]);
  });

  it('the names of an object count as much as its values', () => {
    const names = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`name-of-a-column-${i}`, i]));
    expect(Object.keys(blockOf({ type: 'custom', payload: names }).payload as object).length).toBeGreaterThan(5_000);
  });

  it('takes a value that is nested without end', () => {
    const deep = `${'['.repeat(200_000)}${']'.repeat(200_000)}`;
    const raw = JSON.stringify(eventOf({ type: 'tool-result', output: 0 })).replace('"output":0', `"output":${deep}`);
    expect(Buffer.byteLength(runEventForLiveView(raw, JSON.parse(raw) as object))).toBeLessThan(1_000);
  });

  describe('shows no part of a credential, wherever it stands in a value that is too large', () => {
    const hidden = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    it.each([
      ['database address', `postgres://admin:${hidden}@db.invalid/x`],
      ['GitHub', `ghp_${hidden}`],
      ['JWT', `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${hidden}`],
      ['Stripe', `rk_live_${hidden}`],
      ['Azure', `AccountKey=${hidden}==`],
      ['JSON in a text', `{"n":1,"password":"${hidden}"}`],
    ])('%s', (_, secret) => {
      for (const cut of [1, 10, 20, 30, secret.length - 1]) {
        // The limit falls into the credential, and once each into a text, a list and an object.
        const before = kb(256).slice(0, LIMIT - cut);
        const rows = Array.from({ length: 300 }, () => kb(1));
        const values = [before + secret + kb(50), [...rows.slice(0, 254), secret, ...rows], { a: kb(255), b: secret, c: kb(255) }];
        for (const value of values) {
          for (const shown of [blockOf({ type: 'tool-result', output: value }), blockOf({ type: 'error', message: value }), logOf({ message: value }), logOf({ message: 'm', meta: { value } })]) {
            expect(JSON.stringify(shown).includes(hidden.slice(0, 6))).toBe(false);
          }
        }
      }
    });

    it('a value whose name has no room is left out with it', () => {
      const { output } = blockOf({ type: 'tool-result', output: { headers: [{ name: `X-Api-Key${kb(300)}`, value: 'hunter2' }] } });
      expect(output).toEqual({ headers: [{ name: '[301 KB, too long for the live view]' }] });
      // Also when there is only room for the value.
      const room = kb(256).slice(0, LIMIT - 280);
      for (const naming of ['key', 'name', 'header', 'fieldName']) {
        for (let less = 0; less < 120; less += 5) expect(JSON.stringify(blockOf({ type: 'tool-result', output: { a: room.slice(less), z: { value: 'hunter2', [naming]: 'X-Api-Key' }, more: kb(300) } })).includes('hunter2')).toBe(false);
      }
      // That it is an input of a manifest changes how its name is read.
      expect(blockOf({ type: 'tool-result', output: { name: 'x', displayName: kb(300), value: 'v' } }).output).not.toHaveProperty('value');
    });
  });

  it('a list ends where a row has no room, and what comes after an entry without room is left out whole', () => {
    expect(blockOf({ type: 'tool-result', output: [kb(100), kb(100), kb(100), 'small'] }).output).toEqual([kb(100), kb(100)]);
    const rows = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`row${i}`, { text: kb(1) }]));
    const kept = Object.values(blockOf({ type: 'tool-result', output: rows }).output as object);
    expect(kept.length).toBeGreaterThan(200);
    expect(kept.filter((row) => JSON.stringify(row) === '{}').length).toBeLessThanOrEqual(1);
  });

  it('stays within the limit when the mark is longer than what it hides', () => {
    // Below the limit as it is, and far above it.
    for (const count of [12_000, 100_000]) {
      const rows = Array.from({ length: count }, () => ({ password: 'aB3x' }));
      const { output, shortened } = blockOf({ type: 'tool-result', output: rows });
      expect(shortened).toBeDefined();
      expect((output as unknown[]).length).toBeGreaterThan(5_000);
      expect(JSON.stringify(output)).not.toContain('aB3x');
    }
  });

  /** `value`, and how many of its entries were read so far. A clock measures the other work on the machine, too. */
  const counted = <T extends object>(value: T): { value: T; reads: () => number } => {
    let reads = 0;
    const get = (target: T, key: string | symbol): unknown => {
      if (typeof key === 'string' && key !== 'length') reads += 1;
      return Reflect.get(target, key);
    };
    return { value: new Proxy(value, { get }), reads: () => reads };
  };

  it.each([
    ['names', () => Object.fromEntries(Array.from({ length: 1_000_000 }, (_, i) => [`n${i}`, i]))],
    ['numbers in a list', () => Array.from({ length: 1_000_000 }, (_, i) => i)],
    ['rows', () => Array.from({ length: 1_000_000 }, (_, i) => ({ i, secret: 'x' }))],
  ])('does not read a million %s to the end (svc-1016-07)', (_, make) => {
    const output = counted<object>(make());
    const event = eventOf({ type: 'tool-result', output: output.value });
    const shown = runEventForLiveView('x'.repeat(LIMIT + 1), event);
    expect(shown).toContain('shortened');
    expect(output.reads()).toBeGreaterThan(1_000);
    expect(output.reads()).toBeLessThan(500_000);
  });
});
