import type { MaskedOutput } from '@kineticflux/shared-dto/runs/maskedOutputs';

const isMaskedOutput = (entry: unknown): entry is MaskedOutput => typeof entry === 'object' && entry !== null && typeof (entry as MaskedOutput).vertexId === 'string' && typeof (entry as MaskedOutput).mayRepeat === 'boolean';

/**
 * The result of a run as an agent sent it, with a list of masked outputs that can be
 * read. When the list cannot be, nobody knows which outputs are whole, so all of them
 * count as masked: a later run must not go on with "[REDACTED]". (svc-998-04)
 */
export function withValidMasks(result: Record<string, unknown>): Record<string, unknown> {
  const { maskedOutputs, ...rest } = result;
  if (maskedOutputs === undefined) return result;
  if (Array.isArray(maskedOutputs) && maskedOutputs.every(isMaskedOutput)) {
    return { ...rest, maskedOutputs: maskedOutputs.map(({ vertexId, mayRepeat }) => ({ vertexId, mayRepeat })) };
  }
  const { outputs } = rest;
  return { ...rest, maskedOutputs: Object.keys(typeof outputs === 'object' && outputs !== null ? outputs : {}).map((vertexId) => ({ vertexId, mayRepeat: false })) };
}
