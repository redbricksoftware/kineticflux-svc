import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { PlatformSearchListDTO, PlatformSearchResultDTO, type PlatformSearchType } from '@kineticflux/shared-dto';

/** Row shape returned by the global UUID-exact UNION query. */
interface UuidExactRow {
  type: PlatformSearchType;
  id: string;
  label: string;
  url: string;
  oid: string | null;
}

/** Row shape returned by the email-exact users query. */
interface EmailExactRow {
  id: string;
  email: string;
  fullName: string | null;
}

/** Row shape returned by the external-org-id-exact organizations query. */
interface ExternalOrgIdRow {
  organizationId: string;
  name: string;
  externalOrgId: string;
}

/** Row shape returned by the free-text trigram UNION query. */
interface FreeTextRow {
  type: PlatformSearchType;
  id: string;
  label: string;
  url: string;
  score: number | string | null;
  externalOrgId: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EXT_ORG_RE = /^[A-Z0-9\-_]{1,128}$/;

@Injectable()
export class PlatformSearchService {
  constructor(@InjectDataSource('read') private readonly ds: DataSource) {}

  /**
   * Max rows returned from freeText(). Kept deliberately low: the query
   * fans across 4 tables with trigram scans — a huge limit is a DB hammer.
   * Each inner branch is already capped at LIMIT 5; the outer cap governs how
   * many of those 20 candidates are returned to the caller.
   * XC-dos-limits-F6 / svc-29-F3: clamp at this boundary so NaN or a huge
   * caller-supplied value can never reach the SQL LIMIT bind.
   */
  static readonly MAX_LIMIT = 100;
  static readonly DEFAULT_LIMIT = 20;

  async search(q: string, limitArg?: number): Promise<PlatformSearchListDTO> {
    // Coerce NaN → default, then clamp to [1, MAX_LIMIT].
    const raw = Number.isFinite(limitArg) ? (limitArg as number) : PlatformSearchService.DEFAULT_LIMIT;
    const limit = Math.max(1, Math.min(PlatformSearchService.MAX_LIMIT, Math.floor(raw)));
    const trimmed = (q ?? '').trim();

    if (UUID_RE.test(trimmed)) {
      const items = await this.uuidExact(trimmed);
      return { items, nextCursor: null, interpretedAs: 'uuid-exact' };
    }

    if (EMAIL_RE.test(trimmed)) {
      const items = await this.emailExact(trimmed);
      return { items, nextCursor: null, interpretedAs: 'email' };
    }

    if (EXT_ORG_RE.test(trimmed)) {
      const items = await this.externalOrgIdExact(trimmed);
      if (items.length > 0) return { items, nextCursor: null, interpretedAs: 'external-org-id' };
      // fall through to free-text if no hit
    }

    const items = await this.freeText(trimmed, limit);
    return { items, nextCursor: null, interpretedAs: 'free-text' };
  }

  // The `url`s are paths of web's route table (web/src/app/routes.tsx).
  private async uuidExact(uuid: string): Promise<PlatformSearchResultDTO[]> {
    // Schema-corrected: users.userId (not id), users.emailOrUserName (not email)
    // No organizationId column on users — multi-org via roleMemberships
    const rows = await this.ds.query<UuidExactRow[]>(
      `/* @cross-org: platform-admin global UUID lookup across flows/runs/orgs/users */
      SELECT * FROM (
        SELECT 'flow' AS type, "flowId"::text AS id, "name" AS label,
               '/platform/flows/' || "organizationId" || '/' || "flowId" AS url,
               "organizationId" AS oid
          FROM flows WHERE "flowId" = $1
        UNION ALL
        SELECT 'run', "flowRunId"::text, 'Run ' || substr("flowRunId"::text, 1, 8),
               '/platform/runs/' || "flowRunId",
               "organizationId"
          FROM flow_runs WHERE "flowRunId" = $1
        UNION ALL
        SELECT 'org', "organizationId"::text, "name",
               '/admin/organizations/' || "organizationId",
               NULL
          FROM organizations WHERE "organizationId" = $1
        UNION ALL
        SELECT 'user', "userId"::text, "emailOrUserName",
               '/admin/users/' || "userId",
               NULL
          FROM users WHERE "userId" = $1
      ) m
      `,
      [uuid],
    );
    return rows.map((r) => ({
      type: r.type,
      id: r.id,
      label: r.label,
      url: r.url,
      score: 1.0,
      context: r.oid ? { organizationId: r.oid } : {},
    }));
  }

  private async emailExact(email: string): Promise<PlatformSearchResultDTO[]> {
    // Schema-corrected: emailOrUserName (not email), name (not fullName)
    // No organizationId on users (multi-org via roleMemberships)
    const rows = await this.ds.query<EmailExactRow[]>(
      `SELECT "userId" AS id, "emailOrUserName" AS email, "name" AS "fullName"
         FROM users
         WHERE LOWER("emailOrUserName") = LOWER($1)
         LIMIT 1`,
      [email],
    );
    return rows.map((r) => ({
      type: 'user' as const,
      id: r.id,
      label: `${r.fullName ?? r.email} (${r.email})`,
      url: `/admin/users/${r.id}`,
      score: 1.0,
      context: { email: r.email, fullName: r.fullName },
    }));
  }

  private async externalOrgIdExact(code: string): Promise<PlatformSearchResultDTO[]> {
    const rows = await this.ds.query<ExternalOrgIdRow[]>(
      `SELECT "organizationId", "name", "externalOrgId"
         FROM organizations
         WHERE "externalOrgId" = $1
         LIMIT 1`,
      [code],
    );
    return rows.map((r) => ({
      type: 'org' as const,
      id: r.organizationId,
      label: `${r.name} (${r.externalOrgId})`,
      url: `/admin/organizations/${r.organizationId}`,
      score: 1.0,
      context: { externalOrgId: r.externalOrgId },
    }));
  }

  private async freeText(q: string, limit: number): Promise<PlatformSearchResultDTO[]> {
    // Schema-corrected: users.userId (not id), users.emailOrUserName (not email),
    //                   users.name (not fullName)
    //
    // NOTE: Postgres requires each SELECT inside a UNION ALL to be wrapped in
    // parentheses when an ORDER BY or LIMIT appears on the individual branch.
    // Without parens, the parser treats the ORDER BY as belonging to the whole
    // UNION and rejects the syntax.
    const rows = await this.ds.query<FreeTextRow[]>(
      `/* @cross-org: platform-admin global trigram free-text search across orgs/users/flows */
      SELECT * FROM (
        (
          SELECT 'org'::text AS type, "organizationId"::text AS id, "name" AS label,
                 '/admin/organizations/' || "organizationId" AS url,
                 similarity("name", $1) AS score,
                 "externalOrgId"
            FROM organizations
            WHERE "name" % $1
            ORDER BY "name" <-> $1
            LIMIT 5
        )
        UNION ALL
        (
          SELECT 'org', "organizationId"::text, "name" || ' (' || "externalOrgId" || ')',
                 '/admin/organizations/' || "organizationId",
                 similarity("externalOrgId", $1),
                 "externalOrgId"
            FROM organizations
            WHERE "externalOrgId" IS NOT NULL AND "externalOrgId" % $1
            ORDER BY "externalOrgId" <-> $1
            LIMIT 5
        )
        UNION ALL
        (
          SELECT 'user', "userId"::text, COALESCE("name", "emailOrUserName"),
                 '/admin/users/' || "userId",
                 GREATEST(similarity("emailOrUserName", $1), COALESCE(similarity("name", $1), 0)),
                 NULL
            FROM users
            WHERE "emailOrUserName" % $1 OR ("name" IS NOT NULL AND "name" % $1)
            ORDER BY GREATEST("emailOrUserName" <-> $1, COALESCE("name" <-> $1, 1)) ASC
            LIMIT 5
        )
        UNION ALL
        (
          SELECT 'flow', "flowId"::text, "name",
                 '/platform/flows/' || "organizationId" || '/' || "flowId",
                 similarity("name", $1),
                 NULL
            FROM flows
            WHERE "name" % $1
            ORDER BY "name" <-> $1
            LIMIT 5
        )
      ) results
      ORDER BY score DESC
      LIMIT $2
      `,
      [q, limit],
    );

    return rows.map((r) => ({
      type: r.type,
      id: r.id,
      label: r.label,
      url: r.url,
      score: Number(r.score ?? 0),
      context: r.externalOrgId ? { externalOrgId: r.externalOrgId } : {},
    }));
  }
}
