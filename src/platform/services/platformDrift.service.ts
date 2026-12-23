import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, type FlowGraph, FlowVersion, Organization } from '@kineticflux/shared-dto';
import { ComponentDriftService } from '../../component-drift/services/component-drift.service.js';
import { PlatformDriftListDTO, PlatformDriftRowDTO } from '../dto/platformDrift.dto.js';

export interface ListDriftInput {
  limit: number;
  cursor: string | null;
  organizationId?: string;
  componentName?: string;
  minVersionsBehind?: number;
}

interface FlowRow {
  flowId: string;
  flowName: string;
  organizationId: string;
  organizationName: string;
  externalOrgId: string | null;
  graph: FlowGraph;
}

/** How many flows, with their graphs, to pull from SQL per batch while filling a page. */
const FLOW_FETCH_BATCH = 50;

/**
 * A request ends after this many batches although its page is not full, or a filter that
 * hardly anything matches would read every flow of the platform. Its cursor goes on from
 * there, so a page can have fewer rows than asked for, or none, and still have a next one.
 */
const MAX_BATCHES = 10;

// ── Pagination cursor helpers (SVC-BUG-215) ──────────────────────────────────
//
// The previous cursor was a raw `${orgId}|${flowId}|${vertexId}` string,
// split back apart with `.split('|')` and never shape-checked: a cursor
// without a pipe left `afterFlow` undefined (binding `undefined` into a
// TypeORM param → 500), a non-UUID first segment reached Postgres as a raw
// uuid comparison (22P02 → 500), and — since vertexId comes from
// user-authored graph JSON — a vertexId containing '|' split the cursor into
// more than 3 parts, corrupting `skipVertexUpTo` and silently
// dropping/duplicating rows across pages. The sibling lists
// (platformRuns.service.ts, platformFlows.service.ts) already use a
// base64url-JSON cursor with a type guard and silent-ignore on malformed;
// this adopts the same codec.
interface PlatformDriftCursor {
  o: string;
  f: string;
  /** The last vertex that was sent, or null if nothing is left of that flow. */
  v: string | null;
}

function isPlatformDriftCursor(v: unknown): v is PlatformDriftCursor {
  return (
    typeof v === 'object' && v !== null && typeof (v as Record<string, unknown>).o === 'string' && typeof (v as Record<string, unknown>).f === 'string' && (typeof (v as Record<string, unknown>).v === 'string' || (v as Record<string, unknown>).v === null)
  );
}

type DriftRowKey = PlatformDriftCursor & { v: string };

function encodeDriftCursor(organizationId: string, flowId: string, vertexId: string | null): string {
  return Buffer.from(JSON.stringify({ o: organizationId, f: flowId, v: vertexId })).toString('base64url');
}

function decodeDriftCursor(cursor: string): PlatformDriftCursor | null {
  try {
    const obj: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return isPlatformDriftCursor(obj) ? obj : null;
  } catch {
    return null;
  }
}

/**
 * Compare two (organizationId, flowId, vertexId) keyset tuples field-by-field
 * (never as a joined string — a joined-string compare is what let an
 * embedded '|' corrupt page boundaries in the pre-fix implementation).
 */
function compareDriftCursorTuple(a: DriftRowKey, b: DriftRowKey): number {
  const byOrg = a.o.localeCompare(b.o);
  if (byOrg !== 0) return byOrg;
  const byFlow = a.f.localeCompare(b.f);
  if (byFlow !== 0) return byFlow;
  return a.v.localeCompare(b.v);
}

@Injectable()
export class PlatformDriftService {
  constructor(
    @InjectRepository(Flow, 'read') private readonly flows: Repository<Flow>,
    private readonly drift: ComponentDriftService,
  ) {}

  async listDrift(input: ListDriftInput): Promise<PlatformDriftListDTO> {
    const minBehind = input.minVersionsBehind ?? 1;
    const decodedCursor = input.cursor ? decodeDriftCursor(input.cursor) : null;

    // Keyset start: when resuming, begin AT the cursor's flow (inclusive) so we
    // can finish any vertices of that flow not yet emitted, then skip the
    // already-seen vertices via the in-flow skip below. A malformed cursor
    // decodes to null and is silently ignored (starts from the beginning),
    // matching the sibling lists' convention.
    let afterOrg = decodedCursor ? decodedCursor.o : null;
    let afterFlow = decodedCursor ? decodedCursor.f : null;
    const skipVertexUpTo = decodedCursor ? decodedCursor.v : null;
    let skipping = skipVertexUpTo !== null;

    const items: PlatformDriftRowDTO[] = [];
    let hasMore = false;

    // On the first resumed batch, include the cursor's boundary flow (GTE) so we
    // can drain its remaining vertices; on every later batch, advance past the
    // last flow seen (GT). `inclusiveBoundary` flips after the first batch.
    let inclusiveBoundary = skipping;

    // Pull flows in bounded keyset batches; stop as soon as the page is full.
    batches: for (let batch = 1; ; batch++) {
      const qb = this.flows
        .createQueryBuilder('f')
        .innerJoin(Organization, 'o', 'o.organizationId = f.organizationId')
        // The published version, else the draft. A flow without either cannot drift.
        .innerJoin(FlowVersion, 'v', 'v.flowVersionId = COALESCE(f.publishedVersionId, f.draftVersionId) AND v.organizationId = f.organizationId')
        .select('f.flowId', 'flowId')
        .addSelect('f.name', 'flowName')
        .addSelect('f.organizationId', 'organizationId')
        .addSelect('o.name', 'organizationName')
        .addSelect('o.externalOrgId', 'externalOrgId')
        .addSelect('v.data', 'graph')
        .orderBy('f.organizationId', 'ASC')
        .addOrderBy('f.flowId', 'ASC')
        .limit(FLOW_FETCH_BATCH);

      if (input.organizationId) {
        qb.andWhere('f.organizationId = :oid', { oid: input.organizationId });
      }

      // Keyset predicate on (organizationId, flowId). GTE on the boundary flow
      // for the first resumed batch, GT thereafter.
      if (afterOrg !== null && afterFlow !== null) {
        const cmp = inclusiveBoundary ? '>=' : '>';
        qb.andWhere(`(f.organizationId > :ao OR (f.organizationId = :ao AND f.flowId ${cmp} :af))`, { ao: afterOrg, af: afterFlow });
      }

      const flowRows = await qb.getRawMany<FlowRow>();
      if (flowRows.length === 0) break;

      for (const fr of flowRows) {
        // Page already full from a prior flow in this batch — stop before walking
        // another graph we'd only discard. (We only learn the page
        // is full mid-flow when a single flow's drift overflows it; this guard
        // covers the common case where flow boundaries align with the page.)
        if (items.length === input.limit) {
          hasMore = true;
          break batches;
        }

        // svc-28-F3: sort by vertexId ASC so the localeCompare resume cursor
        // is deterministic regardless of graph-node insertion order.  Without
        // this sort the cursor position (org|flow|vertexId) could compare
        // incorrectly against vertices that appear later in the array but have
        // lexically smaller ids — silently dropping or duplicating them across
        // page boundaries.
        const sortedDrift = this.drift.driftOf(fr.graph).sort((a, b) => a.vertexId.localeCompare(b.vertexId));

        for (const d of sortedDrift) {
          const versionsBehind = d.liveVersion - d.stampedVersion;

          if (versionsBehind < minBehind) continue;
          if (input.componentName && !d.componentId.includes(input.componentName)) continue;

          // Skip vertices already emitted on a prior page. Only applies inside
          // the cursor's boundary flow; once we pass it, skipping is done.
          // Compared as a tuple (never a joined string — see SVC-BUG-215) so a
          // vertexId containing '|' can never corrupt the comparison.
          if (skipping) {
            const rowKey: DriftRowKey = { o: fr.organizationId, f: fr.flowId, v: d.vertexId };
            const cursorKey: DriftRowKey = { o: afterOrg ?? '', f: afterFlow ?? '', v: skipVertexUpTo ?? '' };
            if (compareDriftCursorTuple(rowKey, cursorKey) <= 0) continue;
            skipping = false;
          }

          if (items.length === input.limit) {
            hasMore = true;
            break batches;
          }

          items.push({
            organizationId: fr.organizationId,
            organizationName: fr.organizationName,
            externalOrgId: fr.externalOrgId,
            flowId: fr.flowId,
            flowName: fr.flowName,
            vertexId: d.vertexId,
            componentName: d.componentId,
            currentVersion: d.stampedVersion,
            latestVersion: d.liveVersion,
            versionsBehind,
          });
        }
      }

      // Last flow in this batch becomes the keyset boundary for the next batch.
      // Advance PAST it via GT semantics (inclusiveBoundary=false) so we never
      // recompute it. GTE-on-boundary only applies to the very first resumed
      // batch, to drain the cursor flow's remaining vertices.
      const last = flowRows[flowRows.length - 1];
      afterOrg = last.organizationId;
      afterFlow = last.flowId;
      inclusiveBoundary = false; // every later batch is strictly GT the last flow
      skipping = false; // in-flow skip only applies to the very first resumed flow

      // Fewer rows than a full batch means we've reached the end of the flows.
      if (flowRows.length < FLOW_FETCH_BATCH) break;

      if (batch === MAX_BATCHES) return { items, nextCursor: encodeDriftCursor(last.organizationId, last.flowId, null) };
    }

    const nextCursor = hasMore && items.length > 0 ? encodeDriftCursor(items[items.length - 1].organizationId, items[items.length - 1].flowId, items[items.length - 1].vertexId) : null;

    return { items, nextCursor };
  }
}
