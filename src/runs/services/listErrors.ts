import { cleanAndCut, readLengthFor } from '../../shared/cleanAndCut.js';
import { hideInError } from '../../shared/hideInError.js';

const SHOWN_LENGTH = 300;
const NAME_LENGTH = 100;

const text = (...names: string[]): string => `left(coalesce(${names.map((name) => `"error"->>'${name}'`).join(', ')}), ${readLengthFor(SHOWN_LENGTH)})`;

/**
 * The errors of runs, for the list of runs (web-914-01), as far as `shortErrorOf` needs them. Whatever is
 * stored, a row stays small. `details` is the step that failed, or a list of what is wrong with the flow:
 * of that the first three. Older runs have `errorType` and `errorMessage`.
 */
export const LIST_ERRORS_SQL = `
  SELECT "flowRunId", jsonb_strip_nulls(jsonb_build_object(
    'type', left(coalesce("error"->>'type', "error"->>'errorType'), ${readLengthFor(NAME_LENGTH)}),
    'code', left("error"->>'code', ${readLengthFor(NAME_LENGTH)}),
    'message', ${text('message', 'errorMessage')},
    'userMessage', ${text('userMessage')},
    'details', CASE jsonb_typeof("error"->'details')
      WHEN 'array' THEN (SELECT jsonb_agg(d) FROM jsonb_path_query("error"->'details', '$[0 to 2]') AS d WHERE length(d::text) <= 2000)
      WHEN 'object' THEN jsonb_build_object('vertexId', left("error"->'details'->>'vertexId', 200)) END
  )) AS "error"
  FROM "flow_runs"
  WHERE "organizationId" = $1 AND "flowRunId" = ANY($2::uuid[]) AND jsonb_typeof("error") = 'object'`;

export interface ListedError {
  type?: string;
  code?: string;
  message?: string;
  userMessage?: string;
  details?: object;
}

/** See `cleanAndCut` for the order and for what is left out. */
export function shortErrorOf(error: ListedError): ListedError {
  const short = { ...error };
  for (const [name, length] of [
    ['type', NAME_LENGTH],
    ['code', NAME_LENGTH],
    ['message', SHOWN_LENGTH],
    ['userMessage', SHOWN_LENGTH],
  ] as const) {
    const text = error[name];
    if (text !== undefined) short[name] = cleanAndCut(text, length);
  }
  if (error.details !== undefined) short.details = hideInError(error.details) as object;
  return short;
}
