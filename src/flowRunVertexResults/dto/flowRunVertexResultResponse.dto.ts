import { ApiProperty } from '@nestjs/swagger';
import { FlowRunVertexResultDTO } from '@kineticflux/shared-dto';

/**
 * The wire shape actually served by
 * `GET /organizations/:orgId/runs/:flowRunId/vertex-results`: the shared
 * `FlowRunVertexResultDTO` plus one svc-DERIVED field.
 *
 * It lives in svc rather than shared-dto because `pendingEventSync` is not a
 * column and not a concept any other package produces — it is a statement about
 * svc's own write-convergence state, computed per row on the read path. Adding
 * it here keeps the persisted contract in shared-dto honest and the derived one
 * next to the code that derives it. The addition is purely additive on the wire,
 * so existing clients are unaffected.
 */
export class FlowRunVertexResultResponseDTO extends FlowRunVertexResultDTO {
  /**
   * BUG-QA-5. `true` means: **svc has not yet persisted any lifecycle event for
   * this vertex, so every field below except the payloads is a placeholder.**
   *
   * Two writers fill one row and they do not arrive in a fixed order. Payloads
   * come from the runner's internal POST; `status`, `startedAt`, `finishedAt`,
   * `componentId`, `outputSummary` and the token/cost columns come ONLY from
   * svc's Redis run-events consumer. When the POST wins the race the row is
   * INSERTed by a writer that knows nothing about execution state, and its
   * `status` is a fabricated `BUILDING` chosen to satisfy a NOT NULL column.
   *
   * Clients MUST treat a flagged row as "not reported yet", never as evidence of
   * a running or interrupted vertex. The run inspector's
   * "worker may have been interrupted" / "no output was captured" banners are
   * exactly the wrong response: the run may already have finished successfully.
   * Show a neutral "waiting for run events" state and re-fetch.
   *
   * `false` on every row the consumer has written, including a genuinely
   * in-flight `BUILDING` one — the flag distinguishes the WRITER, not the status.
   *
   * Self-healing and one-way: the consumer's UPDATE fills the real values, and
   * the flag flips to `false` on the next read. It never flips back.
   */
  @ApiProperty({
    description:
      'True when this row was created by the payload-write path before svc persisted any run event for the vertex: ' +
      'status/timings/componentId are placeholders, not observations. Render as "waiting for run events" and re-fetch — ' +
      'never as an interrupted or failed worker. Always false once the run-events consumer has written the row.',
    type: Boolean,
    example: false,
  })
  pendingEventSync!: boolean;
}
