import { z } from 'zod';

// UUIDv7 (and UUIDs in general) regex. We accept any UUID variant + version
// so we don't reject legitimate v4 ids that might still exist in older flows;
// the goal is just to catch model-mangled garbage (truncations, typos,
// wrong-field-name copy-paste) before it hits a downstream lookup that
// returns a less actionable error like "vertex not found".
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A zod string schema that requires a UUID, with an error message designed
 * to nudge the model toward copying the exact UUID returned by a prior tool
 * call (the most common failure mode is small models retyping UUIDs and
 * corrupting a character or two — see bug #8).
 */
export function vertexIdString() {
  return z
    .string()
    .min(1)
    .refine((s) => UUID_RE.test(s), {
      message: 'malformed UUID — copy-paste the exact vertexId returned by add_node (or returned by get_canvas_summary). Do not retype, abbreviate, or modify the UUID.',
    });
}
