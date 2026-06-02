import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { PlatformLookupOrgListDTO, PlatformLookupUserListDTO, PlatformLookupUserMembershipListDTO } from '@kineticflux/shared-dto';

const MIN_QUERY_LENGTH = 2;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;

@Injectable()
export class PlatformLookupService {
  constructor(@InjectDataSource('read') private readonly ds: DataSource) {}

  async lookupUsers(q: string, limit = DEFAULT_LIMIT): Promise<PlatformLookupUserListDTO> {
    const trimmed = q.trim();
    if (trimmed.length < MIN_QUERY_LENGTH) return { items: [], nextCursor: null };
    const safeLimit = Math.min(Math.max(limit, 1), MAX_LIMIT);
    const pattern = `${trimmed.replace(/[%_]/g, '\\$&')}%`;

    const rows: Array<{
      userId: string;
      emailOrUserName: string;
      name: string | null;
      primaryOrgId: string | null;
      primaryOrgName: string | null;
      orgMembershipCount: string;
    }> = await this.ds.query(
      `
      SELECT u."userId",
             u."emailOrUserName",
             u."name",
             rm."organizationId" AS "primaryOrgId",
             o."name" AS "primaryOrgName",
             (
               SELECT COUNT(*)::int FROM role_memberships rm2
                WHERE rm2."userId" = u."userId"
                  AND rm2."organizationId" IS NOT NULL
                  AND rm2."isActive" = TRUE
             ) AS "orgMembershipCount"
        FROM users u
        LEFT JOIN LATERAL (
          SELECT "organizationId"
            FROM role_memberships
            WHERE "userId" = u."userId"
              AND "organizationId" IS NOT NULL
              AND "isActive" = TRUE
            ORDER BY "createdDate" ASC
            LIMIT 1
        ) rm ON TRUE
        LEFT JOIN organizations o ON o."organizationId" = rm."organizationId"
        WHERE LOWER(u."emailOrUserName") LIKE LOWER($1)
           OR LOWER(COALESCE(u."name", '')) LIKE LOWER($1)
        ORDER BY u."emailOrUserName" ASC
        LIMIT $2
      `,
      [pattern, safeLimit],
    );

    return {
      items: rows.map((r) => ({
        userId: r.userId,
        emailOrUserName: r.emailOrUserName,
        name: r.name ?? r.emailOrUserName,
        primaryOrgId: r.primaryOrgId ?? null,
        primaryOrgName: r.primaryOrgName ?? null,
        orgMembershipCount: Number(r.orgMembershipCount ?? 0),
      })),
      nextCursor: null,
    };
  }

  async lookupOrganizations(q: string, limit = DEFAULT_LIMIT): Promise<PlatformLookupOrgListDTO> {
    const trimmed = q.trim();
    if (trimmed.length < MIN_QUERY_LENGTH) return { items: [], nextCursor: null };
    const safeLimit = Math.min(Math.max(limit, 1), MAX_LIMIT);
    const pattern = `%${trimmed.replace(/[%_]/g, '\\$&')}%`;

    const rows: Array<{ organizationId: string; name: string; externalOrgId: string | null }> = await this.ds.query(
      `
      SELECT "organizationId", "name", "externalOrgId"
        FROM organizations
        WHERE LOWER("name") LIKE LOWER($1)
           OR LOWER(COALESCE("externalOrgId", '')) LIKE LOWER($1)
        ORDER BY "name" ASC
        LIMIT $2
      `,
      [pattern, safeLimit],
    );

    return {
      items: rows.map((r) => ({
        organizationId: r.organizationId,
        name: r.name,
        externalOrgId: r.externalOrgId ?? null,
      })),
      nextCursor: null,
    };
  }

  async lookupUserMemberships(userId: string): Promise<PlatformLookupUserMembershipListDTO> {
    const rows: Array<{ organizationId: string; name: string; externalOrgId: string | null }> = await this.ds.query(
      `
      SELECT DISTINCT o."organizationId", o."name", o."externalOrgId"
        FROM role_memberships rm
        INNER JOIN organizations o ON o."organizationId" = rm."organizationId"
        WHERE rm."userId" = $1
          AND rm."organizationId" IS NOT NULL
          AND rm."isActive" = TRUE
        ORDER BY o."name" ASC
      `,
      [userId],
    );

    return {
      items: rows.map((r) => ({
        organizationId: r.organizationId,
        name: r.name,
        externalOrgId: r.externalOrgId ?? null,
      })),
      nextCursor: null,
    };
  }
}
