const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const LOWER_U = 0x75;
const OBJECT = 0x7b;
const LIST = 0x5b;

/** `{`, `[`, `,` and `:`: each value of a JSON text comes with one of them. */
const isStructure = (byte: number): boolean => byte === OBJECT || byte === LIST || byte === 0x2c || byte === 0x3a;

/**
 * Counts what parsing a JSON text would make of it, while it arrives. A limit in bytes alone is not enough, because the
 * memory for parsed JSON goes with the number of its values.
 *
 * What stands inside of strings counts for itself, because a text may be JSON again: the arguments of a tool call are.
 */
export class JsonStructureCounter {
  outside = 0;
  /** Of these the objects and lists, which take the most memory and time. */
  containers = 0;
  inside = 0;
  private inString = false;
  private escaped = false;

  add(chunk: Uint8Array): void {
    let { outside, containers, inside, inString, escaped } = this;
    for (const byte of chunk) {
      if (!inString) {
        if (byte === QUOTE) inString = true;
        else if (isStructure(byte)) {
          outside++;
          if (byte === OBJECT || byte === LIST) containers++;
        }
      } else if (escaped) {
        escaped = false;
        // Any character, so also one of those.
        if (byte === LOWER_U) inside++;
      } else if (byte === BACKSLASH) escaped = true;
      else if (byte === QUOTE) inString = false;
      // A string has no line ends. This one was not closed, and the next line is a text of its own.
      else if (byte === LINE_FEED || byte === CARRIAGE_RETURN) inString = false;
      else if (isStructure(byte)) inside++;
    }
    Object.assign(this, { outside, containers, inside, inString, escaped });
  }
}
