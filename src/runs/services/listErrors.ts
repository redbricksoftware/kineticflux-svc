import { cleanAndCut, readLengthFor } from '../../shared/cleanAndCut.js';

const SHOWN_LENGTH = 300;

const text = (...names: string[]): string => `left(coalesce(${names.map((name) => `"error"->>'${name}'`).join(', ')}), ${readLengthFor(SHOWN_LENGTH)})`;

/**
 * The errors of runs, for the list of runs (web-914-01), as far as `shortErrorOf` needs them. Whatever is
 * stored, a row stays small. `details` is the step that failed, or a list of what is wrong with the flow:
 * of that the first three. Older runs have `errorType` and `errorMessage`.
 */
export const LIST_ERRORS_SQL = `
  SELECT "flowRunId", jsonb_strip_nulls(jsonb_build_object(
    'type', left(coalesce("error"->>'type', "error"->>'errorType'), 100),
    'code', left("error"->>'code', 100),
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
  return {
    ...error,
    ...(error.message !== undefined && { message: cleanAndCut(error.message, SHOWN_LENGTH) }),
    ...(error.userMessage !== undefined && { userMessage: cleanAndCut(error.userMessage, SHOWN_LENGTH) }),
  };
}
