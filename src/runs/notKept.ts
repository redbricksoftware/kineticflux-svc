import type { OutputNotKeptDTO } from '@kineticflux/shared-dto';

/** What the runner stores in place of a value that is too large for the history (its payloadPoster.ts): of the largest fields, or of the whole. */
const isNote = (value: unknown): boolean => {
  if (value === null || typeof value !== 'object' || Object.keys(value).length !== 2) return false;
  const { truncated, note } = value as { truncated?: unknown; note?: unknown };
  return truncated === true && typeof note === 'string' && note.startsWith('Too large to keep');
};

/** The output of a step without those notes, which the Data Mapper took for the data, and what is missing for them (svc-1028-04). */
export function withoutNotes(output: unknown): { output: Record<string, unknown> | null; notKept?: OutputNotKeptDTO } {
  if (isNote(output)) return { output: null, notKept: { everything: true, fields: [] } };
  const kept = (output ?? null) as Record<string, unknown> | null;
  if (kept === null || typeof kept !== 'object' || Array.isArray(kept)) return { output: kept };
  const fields = Object.keys(kept).filter((name) => isNote(kept[name]));
  if (fields.length === 0) return { output: kept };
  return { output: Object.fromEntries(Object.entries(kept).filter(([name]) => !fields.includes(name))), notKept: { everything: false, fields } };
}
