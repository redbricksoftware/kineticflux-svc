/** What `work` takes on the machine that the limits in our tests were written on. */
const REFERENCE_SECONDS = 0.016;

/** The kind of work that the checks do: patterns over a long text, and many small objects. */
function work(): number {
  const text = 'name: a1 token=b2 {"x":"y"} '.repeat(12_000);
  let found = 0;
  for (let i = 0; i < 4; i++) {
    found += text.replace(/[a-z]+=[a-z0-9]+/g, (match) => match.toUpperCase()).length;
    found += text
      .split(' ')
      .map((word, at) => ({ word, at }))
      .filter(({ word }) => /^[a-z]\d$/.test(word)).length;
    found += JSON.stringify(JSON.parse(JSON.stringify(text.split('} ')))).length;
  }
  return found;
}

function best(check: () => unknown, enough: number): number {
  let seconds = Infinity;
  for (let i = 0; i < 5 && seconds >= enough; i++) {
    const start = process.cpuUsage();
    check();
    seconds = Math.min(seconds, process.cpuUsage(start).user / 1e6);
  }
  return seconds;
}

let measured: number | undefined;

/**
 * How many times slower this machine is than the one that the limits were written on, and at least 1.
 * Twice that on CI, where other test files share its few cores.
 * Multiply a limit for the time of a computation by it. A computation that is not linear is far over
 * the limit on each machine.
 */
export function slowness(): number {
  measured ??= Math.max(1, best(work, 0) / REFERENCE_SECONDS) * (process.env.CI ? 2 : 1);
  return measured;
}

/**
 * The time of this process that a check takes, as on the machine that the limits were written on: the
 * best of up to five, because other work on the machine slows it down too.
 */
export function cpuSeconds(check: () => unknown, limit: number): number {
  return best(check, limit * slowness()) / slowness();
}
