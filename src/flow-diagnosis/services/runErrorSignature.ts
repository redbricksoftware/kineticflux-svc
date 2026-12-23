import { FlowRunVertexResult, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { computeErrorSignature } from './errorSignature.util.js';

type FailingVertex = Pick<FlowRunVertexResult, 'vertexId' | 'componentId' | 'status' | 'error'>;

/** Loose read of the FlowRun.error jsonb — its shape varies by producer ({type,message} from the
 *  reconciler/sweep; {errorType,errorMessage} from the terminal bridge). Read both spellings. */
interface RunErrorJson {
  type?: string | null;
  errorType?: string | null;
  code?: string | null;
  errorCode?: string | null;
  message?: string | null;
  errorMessage?: string | null;
}

/** The producer-agnostic `type` of a FlowRun.error jsonb (both spellings). */
export function readRunErrorType(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const e = error as RunErrorJson;
  return e.type ?? e.errorType ?? null;
}

/**
 * Whether a FlowRun.error jsonb carries content that would actually shape the
 * error signature — i.e. at least one field {@link computeErrorSignature} reads:
 * `type`/`errorType`, `code`/`errorCode`, or `message`/`errorMessage`, populated
 * with a non-empty value. Gate 6 uses this instead of a bare truthiness check on
 * the object: a present-but-EMPTY `{}` (or one whose only signature-contributing
 * fields are blank strings) is truthy but contributes nothing beyond `'\n\n\n'`
 * to the signature, so a run with zero FAILED/TIMED_OUT vertices and such an
 * error must skip as NO_ERROR_CONTEXT rather than buy a paid diagnosis of an
 * all-null context.
 */
function hasMeaningfulRunError(error: RunErrorJson | null): boolean {
  if (!error) return false;
  return [error.type, error.errorType, error.code, error.errorCode, error.message, error.errorMessage].some((field) => field != null && (typeof field !== 'string' || field.trim().length > 0));
}

export function failingVerticesOf<T extends Pick<FailingVertex, 'status'>>(vertexResults: readonly T[]): T[] {
  return vertexResults.filter((v) => v.status === VertexResultStatusENUM.FAILED || v.status === VertexResultStatusENUM.TIMED_OUT);
}

/** By what two failures of a flow are the same one. Null if nothing says what the error was. */
export function signatureOfRun(error: unknown, failingVertices: readonly FailingVertex[]): string | null {
  const runErr = (error as RunErrorJson | null | undefined) ?? null;
  if (failingVertices.length === 0 && !hasMeaningfulRunError(runErr)) return null;
  return computeErrorSignature({
    errorType: readRunErrorType(error),
    errorCode: runErr?.code ?? runErr?.errorCode ?? null,
    message: runErr?.message ?? runErr?.errorMessage ?? null,
    failingVertices: failingVertices.map((v) => ({ vertexId: v.vertexId, componentId: v.componentId, errorCode: v.error?.code ?? null })),
  });
}
