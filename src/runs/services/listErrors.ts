import { hideInError } from '../../flows/services/flowSecretsForReaders.js';

/** Of a longer text, the last word is left out: it is cut, and a cut credential is not recognized. */
const READ_LENGTH = 8000;
const SHOWN_LENGTH = 300;

const text = (...names: string[]): string => {
  const value = `coalesce(${names.map((name) => `"error"->>'${name}'`).join(', ')})`;
  return `CASE WHEN length(${value}) > ${READ_LENGTH} THEN regexp_replace(left(${value}, ${READ_LENGTH}), '\\S+$', '') ELSE ${value} END`;
};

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

/**
 * Credentials are taken out before the text is cut, since a part of one has no longer the form of one (svc-953-01).
 * The rules are those for the error of a single run and for the events (svc-955-03). The word that the cut splits
 * is left out as well.
 */
export function shortErrorOf(error: ListedError): ListedError {
  const short = (value: string) => {
    const clean = hideInError(value) as string;
    return clean.length > SHOWN_LENGTH ? clean.slice(0, SHOWN_LENGTH).replace(/\S+$/, '') : clean;
  };
  return {
    ...error,
    ...(error.message !== undefined && { message: short(error.message) }),
    ...(error.userMessage !== undefined && { userMessage: short(error.userMessage) }),
  };
}
