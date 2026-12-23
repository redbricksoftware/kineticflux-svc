// svc/src/mcp-servers/services/mcpServerManagement.service.ts
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, QueryFailedError, Repository } from 'typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { McpServerToolName } from '@kineticflux/shared-dto/mcp-server/mcpServerToolName.entity';
import { MCP_SERVER_RESERVED_SLUGS, MCP_SERVER_SLUG_REGEX } from '@kineticflux/shared-dto/mcp-server/mcpServer.constants';
import type { McpFlowIneligibilityReason } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import type { CreateMcpServerDTO } from '@kineticflux/shared-dto/mcp-server/dto/createMcpServer.dto';
import type { UpdateMcpServerDTO } from '@kineticflux/shared-dto/mcp-server/dto/updateMcpServer.dto';
import type { UpsertMcpServerFlowDTO } from '@kineticflux/shared-dto/mcp-server/dto/upsertMcpServerFlow.dto';
import type { CreateMcpClientDTO } from '@kineticflux/shared-dto/mcp-server/dto/createMcpClient.dto';
import type { EligibleFlowDTO, McpClientResponseDTO, McpClientSecretRevealDTO, McpServerFlowAssignmentDTO, McpServerResponseDTO, McpServerToolPreviewDTO } from '@kineticflux/shared-dto/mcp-server/dto/mcpServerResponse.dto';
import { McpServerModeENUM } from '@kineticflux/shared-dto/enums/mcpServer.enum';
import { McpServerFlowKindENUM } from '@kineticflux/shared-dto/enums/mcpServerFlow.enum';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { evaluateFlowToolEligibility, type FlowToolEligibility } from '../../flows/services/flowInterfaceSchema.util.js';
import { canonicalServerUrl } from '../../oauth/oauth.config.js';
import { OAuthClientService } from '../../oauth/services/oauthClient.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { StringUtil } from '../../utils/string.util.js';
import { MCP_SERVER_EVENTS } from '../events/mcpServer.events.js';
import { McpServerToolsetService, RESERVED_TOOL_NAMES } from './mcpServerToolset.service.js';

/** `GET /:id` response shape — the base row DTO plus the live toolset preview (spec D §8/§15). */
export interface McpServerDetailDTO extends McpServerResponseDTO {
  tools: McpServerToolPreviewDTO[];
}

const RESERVED_SLUGS: readonly string[] = MCP_SERVER_RESERVED_SLUGS;

/** `MCP_SERVER_SLUG_REGEX`'s length bound: `^[a-z][a-z0-9-]{1,63}$` -> 2-64 chars total. */
const MAX_SLUG_LEN = 64;
const MIN_SLUG_LEN = 2;

// Bounds the suggestion retry loop below (SEC fix, review wave 1: an
// unbounded `while (existingSlugs.has(candidate))` combined with a
// suffix-truncating clamp could spin forever -- see `appendSuffixSafely`
// doc). 1000 collisions on one derived base is already a wildly pathological
// org state; past that we ask the caller for an explicit slug instead of
// hanging the event loop.
const MAX_SUGGESTION_ATTEMPTS = 1000;

/** One message per ineligibility reason — the 422 body and the eligible-flows read stay in step. */
const ELIGIBILITY_MESSAGES: Record<McpFlowIneligibilityReason, string> = {
  NOT_PUBLISHED: 'Flow has no published version and cannot be exposed as an MCP tool.',
  NOT_CALLABLE: 'Flow interface is not callable (no FlowInputTrigger) and cannot be exposed as an MCP tool.',
  SCHEMA_UNDERIVABLE: 'Flow interface declares inputs that cannot be turned into a tool schema. Fix the offending field on the FlowInputTrigger and republish.',
  FLOW_DISABLED: 'Flow is disabled and cannot be exposed as an MCP tool. Enable it first.',
};

/**
 * Lowercases + transliterates a display name into a slug BODY that already
 * satisfies `MCP_SERVER_SLUG_REGEX`'s character class and length bounds
 * (first-char letter, `[a-z0-9-]` afterwards, 2-64 chars total) — but does
 * NOT check reserved words or collisions; callers layer that on.
 */
function baseSlugFromName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip combining diacritics after NFKD split (e.g. "café" -> "cafe", not "caf-e")
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  let base = cleaned.length > 0 ? cleaned : 'server';
  // MCP_SERVER_SLUG_REGEX requires a letter-first slug; a name that's all
  // digits/symbols (e.g. "123") would otherwise produce a digit-first slug.
  if (!/^[a-z]/.test(base)) base = `s-${base}`;
  return clampSlug(base);
}

/**
 * Clamps a single, suffix-FREE candidate to the regex's length bound. Only
 * safe on a string that never grows again afterward -- NEVER call this on
 * `${base}-${n}` inside a retry loop (see `appendSuffixSafely`, which
 * truncates the base instead so a numeric suffix always survives).
 */
function clampSlug(slug: string): string {
  let s = slug.length > MAX_SLUG_LEN ? slug.slice(0, MAX_SLUG_LEN).replace(/-+$/g, '') : slug;
  if (s.length < MIN_SLUG_LEN) s = s.padEnd(MIN_SLUG_LEN, '0');
  return s;
}

/**
 * Appends `suffix` (e.g. `-server`, `-2`, `-1000`) to `base`, truncating the
 * BASE -- never the suffix -- so the result always fits `MAX_SLUG_LEN` AND
 * the suffix is always fully present in the output.
 *
 * SEC fix (review wave 1, Critical DoS): the previous implementation built
 * `${base}-${n}` and then clamped the WHOLE string to 64 chars. When `base`
 * was already 63-64 chars (well within `CreateMcpServerDTO.name`'s 120-char
 * budget), slicing the combined string back to 64 chars dropped the numeric
 * suffix entirely (and any trailing `-` it left behind was then stripped
 * too) -- so `candidate === base` on EVERY iteration of the caller's retry
 * loop, and `while (existingSlugs.has(candidate))` never terminated. Node is
 * single-threaded, so that hung the entire svc event loop for every tenant,
 * reachable by any `MCP_SERVER_MANAGE` holder simply POSTing two servers
 * with the same long `name` and no explicit `slug`. Truncating the base
 * first (leaving deterministic headroom for the suffix) makes every `n`
 * yield a syntactically distinct candidate, so the loop is guaranteed to
 * make progress every iteration.
 */
function appendSuffixSafely(base: string, suffix: string): string {
  const maxBaseLen = Math.max(1, MAX_SLUG_LEN - suffix.length);
  const truncatedBase = base.length > maxBaseLen ? base.slice(0, maxBaseLen).replace(/-+$/g, '') : base;
  return `${truncatedBase}${suffix}`;
}

/**
 * Rejects a slug that does not satisfy `MCP_SERVER_SLUG_REGEX`.
 *
 * Both write paths already re-check `RESERVED_SLUGS` in-service so a DIRECT
 * caller (a test, a future internal caller) gets the same answer as the HTTP
 * validation pipe. Shape conformance is part of that same guarantee: an
 * invalid slug IS the canonical MCP server URL (`canonicalServerUrl`), and
 * `parseCanonicalServerUrl` is strict by design, so a persisted uppercase /
 * underscored / overlong slug produces a row whose URL never round-trips.
 * The regex carries the length bound itself (`^[a-z][a-z0-9-]{1,63}$` — 2-64
 * chars), so there is no separate length check to duplicate.
 *
 * The offending value is deliberately NOT echoed back: a direct caller is
 * under no DTO `@MaxLength`, so the input can be arbitrarily long. The
 * message matches `CreateMcpServerDTO`'s decorator message verbatim.
 */
function assertSlugShape(slug: string): void {
  if (!MCP_SERVER_SLUG_REGEX.test(slug)) {
    throw new BadRequestException('slug must match ^[a-z][a-z0-9-]{1,63}$');
  }
}

/**
 * Narrow a thrown value to a Postgres unique-violation (SQLSTATE 23505) as
 * TypeORM surfaces it — same shape `organization.service.ts`'s
 * `rethrowSlugConflict` checks. Both write paths below pre-check for a
 * conflict (so the common case still gets a descriptive 409 without touching
 * the DB), but a check-then-insert is not atomic: a concurrent request can
 * claim the name in the window between the SELECT and the INSERT, and only the
 * unique index catches that. Without this, the loser's request 500s.
 */
function isUniqueViolation(err: unknown): boolean {
  return err instanceof QueryFailedError && (err as QueryFailedError & { code?: string }).code === '23505';
}

/**
 * Cheap list-view approximation of `resolveToolset(server).length` — see the
 * `list()` doc comment for why this deliberately does NOT verify
 * published/callable status per candidate flow.
 *
 * Pure: both inputs are already-batched reads (`assignments` are THIS
 * server's rows, `orgFlowCount` the one org-wide total), so a page of any
 * size costs the same two queries.
 */
function approximateToolCount(server: McpServer, assignments: readonly McpServerFlow[], orgFlowCount: number): number {
  if (server.mode === McpServerModeENUM.SELECTED) {
    return assignments.filter((a) => a.kind === McpServerFlowKindENUM.INCLUDE && a.enabled).length;
  }
  const excludeCount = assignments.filter((a) => a.kind === McpServerFlowKindENUM.EXCLUDE).length;
  return Math.max(0, orgFlowCount - excludeCount);
}

/**
 * Server-side slug suggestion (spec D §8/§15, task 9): slugify the display
 * name, clamp to the regex, steer away from reserved words, then suffix
 * `-2`, `-3`, … until it no longer collides with an existing slug in the
 * same org. Only used when the caller omits `slug` on create — an
 * explicitly-supplied slug is validated (reserved / collision) and rejected
 * outright rather than silently mutated.
 */
export function suggestSlug(name: string, existingSlugs: ReadonlySet<string>): string {
  let base = baseSlugFromName(name);
  if (RESERVED_SLUGS.includes(base)) base = appendSuffixSafely(base, '-server');
  if (!existingSlugs.has(base)) return base;

  // Bounded retry loop (see MAX_SUGGESTION_ATTEMPTS + appendSuffixSafely doc):
  // every candidate is syntactically distinct because the suffix always
  // survives truncation, so this always makes progress and always
  // terminates -- either with a genuinely unique slug or the exception below.
  for (let n = 2; n <= MAX_SUGGESTION_ATTEMPTS; n++) {
    const candidate = appendSuffixSafely(base, `-${n}`);
    if (!existingSlugs.has(candidate)) return candidate;
  }

  throw new ConflictException({
    code: 'SLUG_SUGGESTION_EXHAUSTED',
    message: `Could not derive a unique slug from "${name}" after ${MAX_SUGGESTION_ATTEMPTS} attempts. Please supply an explicit slug.`,
  });
}

/**
 * Management CRUD + flow-assignment service for virtual MCP servers (program
 * D, spec §8/§15, task 9). Sibling to `McpServerToolsetService` (read-only
 * toolset derivation, task 4) and `McpServerDispatchService` (runtime
 * tools/call, task 7) — this service owns the admin-facing lifecycle: create/
 * update/delete a server, attach/detach flows, and report eligibility.
 *
 * Org-scoping: `McpServer` carries `organizationId` directly, so every
 * lookup filters on it. `McpServerFlow` has NO `organizationId` column (see
 * its entity comment) — org integrity flows through the parent `McpServer`
 * row, which is ALWAYS loaded org-scoped first before any child-assignment
 * query runs. This mirrors `McpServerToolsetService.resolveToolset`, which
 * takes an already-org-verified `McpServer` and queries `McpServerFlow` by
 * `mcpServerId` alone.
 */
@Injectable()
export class McpServerManagementService {
  private readonly logger = new Logger(McpServerManagementService.name);

  constructor(
    @InjectRepository(McpServer) private readonly serverWrite: Repository<McpServer>,
    @InjectRepository(McpServer, 'read') private readonly serverRead: Repository<McpServer>,
    @InjectRepository(McpServerFlow) private readonly assignWrite: Repository<McpServerFlow>,
    @InjectRepository(McpServerFlow, 'read') private readonly assignRead: Repository<McpServerFlow>,
    @InjectRepository(McpServerToolName) private readonly toolNameWrite: Repository<McpServerToolName>,
    @InjectRepository(McpServerToolName, 'read') private readonly toolNameRead: Repository<McpServerToolName>,
    @InjectRepository(Flow, 'read') private readonly flowRead: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read') private readonly versionRead: Repository<FlowVersion>,
    // WRITER, not replica: `delete()` enumerates bound clients through this
    // one (see its doc) so a just-minted client cannot slip through the audit
    // loop. Every other client read here is an ordinary list/lookup and stays
    // on the replica.
    @InjectRepository(OAuthClient) private readonly oauthClientWrite: Repository<OAuthClient>,
    @InjectRepository(OAuthClient, 'read') private readonly oauthClientRead: Repository<OAuthClient>,
    private readonly toolset: McpServerToolsetService,
    private readonly oauthClientService: OAuthClientService,
    private readonly events: KFEventEmitterV2,
  ) {}

  // ---- list / detail ----------------------------------------------------

  /**
   * `GET /`. Tool count per row is an APPROXIMATION, not
   * `McpServerToolsetService.resolveToolset(server).length` — resolveToolset
   * does a batched-but-still-real flow+version load per server; running it
   * once per row here would turn a single list request into an O(N) fan-out
   * of sub-queries for orgs with many virtual servers. The approximation
   * (see `approximateToolCount`) skips the published/callable filter, so it
   * can overcount a server that includes a flow which has since been
   * unpublished or made non-callable. `GET /:id` (findDetail) always uses the
   * real `resolveToolset` — a single-row call pays that cost gladly for
   * accuracy.
   *
   * The approximation is itself batched: ONE `In(serverIds)` assignments read
   * for the whole page, and — because every row on the page belongs to the
   * SAME organization — at most ONE org flow count, taken only if some row is
   * in ALL_EXCEPT mode. A per-row `find` + `count` under an unbounded
   * `Promise.all` was still the O(N) fan-out this comment set out to avoid,
   * just one query cheaper per row.
   */
  async list(organizationId: string): Promise<McpServerResponseDTO[]> {
    const servers = await this.serverRead.find({ where: { organizationId }, order: { createdAt: 'DESC' } });
    if (servers.length === 0) return [];

    const assignments = await this.assignRead.find({ where: { mcpServerId: In(servers.map((s) => s.mcpServerId)) } });
    const assignmentsByServer = new Map<string, McpServerFlow[]>();
    for (const assignment of assignments) {
      const bucket = assignmentsByServer.get(assignment.mcpServerId);
      if (bucket) bucket.push(assignment);
      else assignmentsByServer.set(assignment.mcpServerId, [assignment]);
    }

    // Only ALL_EXCEPT rows subtract from the org total, so a page of purely
    // SELECTED servers never pays for the count at all.
    const orgFlowCount = servers.some((s) => s.mode !== McpServerModeENUM.SELECTED) ? await this.flowRead.count({ where: { organizationId } }) : 0;

    return servers.map((server) => this.toResponseDTO(server, approximateToolCount(server, assignmentsByServer.get(server.mcpServerId) ?? [], orgFlowCount)));
  }

  async findDetail(organizationId: string, mcpServerId: string): Promise<McpServerDetailDTO> {
    const server = await this.getOrgScopedOrThrow(organizationId, mcpServerId);
    const resolved = await this.toolset.resolveToolset(server);

    const flowIds = [...new Set(resolved.map((t) => t.flowId))];
    const flows = flowIds.length ? await this.flowRead.find({ where: { flowId: In(flowIds), organizationId } }) : [];
    const flowNameById = new Map(flows.map((f) => [f.flowId, f.name]));

    const tools: McpServerToolPreviewDTO[] = resolved.map((t) => ({
      toolName: t.toolName,
      description: t.description,
      flowId: t.flowId,
      flowName: flowNameById.get(t.flowId) ?? t.flowId,
      inputFields: Object.keys((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}),
    }));

    return { ...this.toResponseDTO(server, resolved.length), tools };
  }

  // ---- create / update / delete -----------------------------------------

  async create(organizationId: string, dto: CreateMcpServerDTO, actorUserId: string): Promise<McpServerResponseDTO> {
    if (StringUtil.isUndefinedOrBlank(dto.name)) throw new BadRequestException('name is required');

    const existingSlugs = await this.orgSlugSet(organizationId);

    let slug: string;
    if (dto.slug) {
      // Shape + reserved checks are also enforced by CreateMcpServerDTO's
      // @Matches(MCP_SERVER_SLUG_REGEX) / @IsNotReservedSlug at the HTTP
      // validation-pipe layer; re-checked here so direct service callers
      // (tests, future internal callers) get the same guarantee. See
      // `assertSlugShape` for why BOTH belong here, not just the reserved one.
      assertSlugShape(dto.slug);
      if (RESERVED_SLUGS.includes(dto.slug)) {
        throw new BadRequestException(`slug '${dto.slug}' is reserved`);
      }
      if (existingSlugs.has(dto.slug)) {
        throw new ConflictException({ code: 'MCP_SERVER_SLUG_CONFLICT', message: `slug '${dto.slug}' is already in use in this organization` });
      }
      slug = dto.slug;
    } else {
      slug = suggestSlug(dto.name, existingSlugs);
    }

    // `uq_mcp_servers_org_slug` (migration 1780280000000) is the only unique
    // index on this table besides the uuidv7 PK, so a 23505 here is always the
    // slug losing a race with a concurrent create — translate it to the SAME
    // 409 body the pre-check above returns rather than surfacing a 500.
    let server: McpServer;
    try {
      server = await this.serverWrite.save(
        this.serverWrite.create({
          organizationId,
          name: dto.name,
          slug,
          description: dto.description ?? null,
          mode: dto.mode ?? McpServerModeENUM.SELECTED,
          syncTimeoutMs: dto.syncTimeoutMs ?? 30000,
          isEnabled: true,
          createdBy: actorUserId,
        }),
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException({ code: 'MCP_SERVER_SLUG_CONFLICT', message: `slug '${slug}' is already in use in this organization` });
      }
      throw err;
    }

    this.events.emit(MCP_SERVER_EVENTS.CREATED, {
      organizationId,
      mcpServerId: server.mcpServerId,
      actorUserId,
      name: server.name,
      slug: server.slug,
      mode: server.mode,
    });

    // Single-row cost — a freshly-created ALL_EXCEPT server can already expose
    // every published+callable org flow, so the accurate resolveToolset count
    // (not the list-view approximation) is worth paying for here.
    const tools = await this.toolset.resolveToolset(server);
    return this.toResponseDTO(server, tools.length);
  }

  /**
   * `PATCH /:id`. A slug change is a breaking change (it IS the canonical
   * resource URL bound into every OAuth 2.1 access token audience for this
   * server, per `canonicalServerUrl`) — rejected with 400 unless the caller
   * passes `confirmBreakingSlugChange: true`.
   *
   * `changedFields` records only fields whose SUBMITTED value differs from the
   * stored one, and drives whether this is a mutation at all: every field on
   * `UpdateMcpServerDTO` is `@IsOptional()` and no controller rejects an empty
   * body, so a PATCH that changes nothing is an ordinary request. It must not
   * reach `save` (which would bump `updatedAt`) or the event bus (which would
   * carry `changedFields: []` into every audit consumer) — "emit an event on
   * every mutation" does not make a no-op a mutation.
   */
  async update(organizationId: string, mcpServerId: string, dto: UpdateMcpServerDTO, actorUserId: string): Promise<McpServerResponseDTO> {
    const server = await this.getOrgScopedOrThrow(organizationId, mcpServerId, this.serverWrite);

    const changedFields: string[] = [];

    if (dto.slug !== undefined && dto.slug !== server.slug) {
      if (dto.confirmBreakingSlugChange !== true) {
        throw new BadRequestException({
          code: 'SLUG_CHANGE_REQUIRES_CONFIRMATION',
          message: 'Changing the slug changes the canonical MCP server URL and breaks existing client connections. Pass confirmBreakingSlugChange: true to proceed.',
        });
      }
      assertSlugShape(dto.slug);
      if (RESERVED_SLUGS.includes(dto.slug)) {
        throw new BadRequestException(`slug '${dto.slug}' is reserved`);
      }
      const conflict = await this.serverRead.findOne({ where: { organizationId, slug: dto.slug } });
      if (conflict && conflict.mcpServerId !== mcpServerId) {
        throw new ConflictException({ code: 'MCP_SERVER_SLUG_CONFLICT', message: `slug '${dto.slug}' is already in use in this organization` });
      }
      server.slug = dto.slug;
      changedFields.push('slug');
    }

    if (dto.name !== undefined) {
      // Blankness is rejected on every submission, changed or not — a caller
      // that sends whitespace gets told so rather than a silent 200.
      if (StringUtil.isUndefinedOrBlank(dto.name)) throw new BadRequestException('name must not be blank');
      if (dto.name !== server.name) {
        server.name = dto.name;
        changedFields.push('name');
      }
    }
    if (dto.description !== undefined && dto.description !== server.description) {
      server.description = dto.description;
      changedFields.push('description');
    }
    if (dto.mode !== undefined && dto.mode !== server.mode) {
      server.mode = dto.mode;
      changedFields.push('mode');
    }
    if (dto.syncTimeoutMs !== undefined && dto.syncTimeoutMs !== server.syncTimeoutMs) {
      server.syncTimeoutMs = dto.syncTimeoutMs;
      changedFields.push('syncTimeoutMs');
    }
    if (dto.isEnabled !== undefined && dto.isEnabled !== server.isEnabled) {
      server.isEnabled = dto.isEnabled;
      changedFields.push('isEnabled');
    }

    if (changedFields.length === 0) {
      const unchangedTools = await this.toolset.resolveToolset(server);
      return this.toResponseDTO(server, unchangedTools.length);
    }

    // The slug pre-check above reads the REPLICA, so it is doubly lag-prone,
    // and it is a check-then-write either way: a concurrent create/update can
    // claim the same (organizationId, slug) in the window and only
    // `uq_mcp_servers_org_slug` catches that. Translate to the SAME 409 body
    // the pre-check returns, exactly as `create` does — without this the loser
    // 500s (`GlobalExceptionFilter` has no 23505 arm).
    //
    // Gated on the slug having actually changed, mirroring `assignFlow`'s
    // `toolName !== null` gate: an UPDATE that leaves the slug alone cannot
    // trip that index, so a 23505 there belongs to some other constraint and
    // must surface unchanged rather than be relabelled a slug conflict.
    let saved: McpServer;
    try {
      saved = await this.serverWrite.save(server);
    } catch (err) {
      if (changedFields.includes('slug') && isUniqueViolation(err)) {
        throw new ConflictException({ code: 'MCP_SERVER_SLUG_CONFLICT', message: `slug '${server.slug}' is already in use in this organization` });
      }
      throw err;
    }

    this.events.emit(MCP_SERVER_EVENTS.UPDATED, {
      organizationId,
      mcpServerId: saved.mcpServerId,
      actorUserId,
      changedFields,
    });

    const tools = await this.toolset.resolveToolset(saved);
    return this.toResponseDTO(saved, tools.length);
  }

  /**
   * `DELETE /:id`. FK investigation (program C migration
   * `1780280000000-McpServersAndOauth`): `oauth_clients.mcpServerId`,
   * `oauth_consent_grants.mcpServerId`, `oauth_pending_authorizations`,
   * `oauth_authorization_codes`, `oauth_refresh_tokens` (all `mcpServerId`)
   * AND `mcp_server_flows.mcpServerId` are every one of them
   * `REFERENCES … ON DELETE CASCADE`. So the DB alone guarantees no
   * orphaned client/grant/assignment rows once the `mcp_servers` row is
   * removed — cascade satisfies the "disabled/revoked" spec intent by
   * construction.
   *
   * We still explicitly `OAuthClientService.disableClient` every bound
   * client BEFORE the delete, for one reason that survives the cascade:
   * `disableClient` also emits an `OAUTH_EVENTS.CLIENT_DISABLED` AUDIT
   * event (via `OauthAuditService` → `KFEventEmitterV2`), which is NOT a row
   * in a `mcpServerId`-FK'd table — it's an event-bus emission an audit-log
   * consumer downstream may persist elsewhere. Without this step, a bound
   * client would simply vanish with no audit trail explaining why. Setting
   * `disabledAt` itself is moot (the row is deleted in the same call
   * immediately after), but the audit breadcrumb is not.
   *
   * This is deliberately NOT wrapped in a single DB transaction with the
   * server delete: `OAuthClientService.disableClient` reads/writes through
   * its OWN injected repositories (from `OauthModule`'s `forFeature`), not
   * an `EntityManager` this service could thread through — unlike e.g.
   * `SecretRefService.markInactive(em, …)`, `OAuthClientService` has no
   * transaction-aware entry point. Wrapping the two calls in
   * `dataSource.transaction()` would NOT make them atomic (the disable
   * writes would still autocommit on their own connection), so doing that
   * would be a false sense of safety, not real one. Instead this follows
   * the same "best-effort side-channel action before a hard delete" shape
   * as `ConnectorInstanceService.revokeOAuthTokenIfApplicable`: a disable
   * failure is logged and swallowed rather than aborting the delete,
   * because the eventual state (client gone) is identical either way once
   * the cascade fires.
   *
   * The enumeration below runs on the WRITER for that same reason. Since the
   * audit breadcrumb is the entire point, a client minted moments ago —
   * committed to the writer, not yet on the replica — must not be invisible
   * here: it would vanish with the cascade with no `CLIENT_DISABLED` trail
   * and no place in `disabledClientCount`. A delete is already a write-path
   * operation, so there is no replica-offload argument to trade against.
   */
  async delete(organizationId: string, mcpServerId: string, actorUserId: string): Promise<void> {
    const server = await this.getOrgScopedOrThrow(organizationId, mcpServerId, this.serverWrite);

    const boundClients = await this.oauthClientWrite.find({ where: { organizationId, mcpServerId } });
    // mcpserverman-1-3: the loop is best-effort (a disable failure is logged and
    // swallowed, not fatal), so the DELETED event must report the number of
    // clients that ACTUALLY emitted a CLIENT_DISABLED audit breadcrumb — not the
    // enumerated `boundClients.length`, which overstates the count whenever a
    // disable throws. Count only successful disables.
    let disabledClientCount = 0;
    for (const client of boundClients) {
      try {
        await this.oauthClientService.disableClient(client.clientId);
        disabledClientCount += 1;
      } catch (err) {
        this.logger.warn(`McpServerManagementService.delete: failed to disable bound OAuthClient ${client.clientId} before server delete (cascade will remove it regardless) — ${(err as Error).message}`, {
          organizationId,
          mcpServerId,
          clientId: client.clientId,
        });
      }
    }

    // ON DELETE CASCADE (see class-level doc) removes mcp_server_flows,
    // oauth_clients, oauth_consent_grants, oauth_pending_authorizations,
    // oauth_authorization_codes, and oauth_refresh_tokens bound to this row.
    await this.serverWrite.delete({ mcpServerId, organizationId });

    this.events.emit(MCP_SERVER_EVENTS.DELETED, {
      organizationId,
      mcpServerId,
      actorUserId,
      slug: server.slug,
      disabledClientCount,
    });
  }

  // ---- flow assignment ----------------------------------------------------

  /**
   * `PUT /:id/flows/:flowId`. Full-replace upsert semantics (a PUT, not a
   * PATCH): every optional field defaults (`toolName`/`toolDescription` →
   * null, `enabled` → true) on EVERY call, insert or update alike — matching
   * "here is the complete desired assignment state", not a partial merge.
   *
   * Eligibility (spec D §15): only `kind: INCLUDE` requires the flow be
   * published + callable — an INCLUDE row for a flow that IS published needs
   * no further visibility check (org membership already gates read access;
   * PUBLIC/PRIVATE `AccessTypeENUM` is irrelevant here). `EXCLUDE` never
   * needs eligibility — you can always carve a flow out.
   */
  async assignFlow(organizationId: string, mcpServerId: string, flowId: string, dto: UpsertMcpServerFlowDTO, actorUserId: string): Promise<McpServerFlowAssignmentDTO> {
    const server = await this.getOrgScopedOrThrow(organizationId, mcpServerId);

    const flow = await this.flowRead.findOne({ where: { flowId, organizationId } });
    if (!flow) throw new NotFoundException(`Flow ${flowId} not found in this organization`);

    // mcpserverman-1-1: `toolName`/`toolDescription` are INCLUDE-only overrides.
    // An EXCLUDE row never surfaces a tool, yet the toolName-persist +
    // reservation-upsert below run regardless of kind — so an EXCLUDE carrying
    // a toolName would persist that name onto the mcp_server_flows row AND
    // reserve it in mcp_server_tool_names. `McpServerToolsetService.assignToolNames`
    // then claims that name into its `used` set (it walks EVERY assignment, not
    // just eligible ones), silently suffixing a legitimately-INCLUDEd flow whose
    // derived name matches to `<name>_2` — the exact client-facing rename the
    // reservation system exists to prevent. Reject it outright, consistent with
    // this method's other malformed-input guards. An INCLUDE→EXCLUDE transition
    // drops the override by re-submitting with no toolName; the `clearingOverride`
    // path below then releases the stale reservation, so nothing lingers to squat.
    if (dto.kind === McpServerFlowKindENUM.EXCLUDE && (dto.toolName != null || dto.toolDescription != null)) {
      throw new BadRequestException({
        code: 'MCP_EXCLUDE_TOOLNAME_NOT_ALLOWED',
        message: 'toolName and toolDescription are not allowed on EXCLUDE assignments — an excluded flow never surfaces a tool.',
      });
    }

    if (dto.kind === McpServerFlowKindENUM.INCLUDE) {
      await this.assertCallable(flow);
    }

    if (dto.toolName) {
      // Finding #5: an override can't claim a name McpServerRuntimeController
      // routes to a companion handler (kf_get_run_result/kf_list_flows/
      // kf_list_runs) BEFORE any flow-tool lookup — that would either shadow
      // the flow tool outright or (once resolveToolset's dedup suffixes it
      // away, see mcpServerToolset.service.ts) silently rename this flow's
      // tool out from under the admin who just set it.
      if (RESERVED_TOOL_NAMES.has(dto.toolName)) {
        throw new ConflictException({ code: 'MCP_TOOL_NAME_RESERVED', message: `toolName '${dto.toolName}' is reserved for a built-in MCP tool and cannot be used as an override.` });
      }

      const conflict = await this.assignRead.findOne({ where: { mcpServerId, toolName: dto.toolName } });
      if (conflict && conflict.flowId !== flowId) {
        throw new ConflictException({ code: 'MCP_TOOL_NAME_CONFLICT', message: `toolName '${dto.toolName}' is already used by another flow on this server.` });
      }

      // Finding #4: the check above only sees flows with a PERSISTED
      // McpServerFlow row carrying an explicit toolName. A flow exposed
      // under its slugified DEFAULT name (no row, or a row with toolName
      // null — e.g. any ALL_EXCEPT candidate) has no row to find, so it
      // would pass the check above and then get silently renamed to
      // `<name>_2` by resolveToolset's dedup once both flows resolve —
      // hijacking whichever flow sorts second (flowId order) out from under
      // existing MCP clients calling it by name. resolveToolset is the
      // single source of truth for effective names (mirrors tools/list
      // exactly, incl. mode-dependent eligibility) — reusing it here rather
      // than re-deriving slugs keeps this check from drifting out of sync.
      const resolved = await this.toolset.resolveToolset(server);
      const derivedConflict = resolved.find((t) => t.toolName === dto.toolName && t.flowId !== flowId);
      if (derivedConflict) {
        throw new ConflictException({ code: 'MCP_TOOL_NAME_CONFLICT', message: `toolName '${dto.toolName}' is already used by another flow's derived name on this server.` });
      }

      // `resolved` only covers flows CURRENTLY in the toolset. A flow that is
      // temporarily unpublished/broken still holds its auto-assigned
      // reservation — that is the point of reservations — so handing its name
      // to someone else here would break its stability the moment it recovers.
      const reserved = await this.toolNameRead.findOne({ where: { mcpServerId, toolName: dto.toolName } });
      if (reserved && reserved.flowId !== flowId) {
        throw new ConflictException({ code: 'MCP_TOOL_NAME_CONFLICT', message: `toolName '${dto.toolName}' is reserved by another flow on this server.` });
      }
    }

    const assignment: McpServerFlowAssignmentDTO = {
      kind: dto.kind,
      toolName: dto.toolName ?? null,
      toolDescription: dto.toolDescription ?? null,
      enabled: dto.enabled ?? true,
    };

    // Only needed on the clear-an-override path (see the transaction below);
    // the override path never reads it, so this costs nothing there.
    const clearingOverride = assignment.toolName === null && (await this.assignWrite.findOne({ where: { mcpServerId, flowId } }))?.toolName != null;

    // ATOMIC upsert on the (mcpServerId, flowId) unique index — mirrors
    // OAuthAuthorizationService.upsertConsentGrant's INSERT … ON CONFLICT DO
    // UPDATE pattern (not read-then-write), so two concurrent PUTs for the
    // same (server, flow) can't both read "none exists" and both INSERT.
    // No `as Partial<McpServerFlow>` cast (unlike `.save`): `.upsert()` takes
    // the stricter QueryDeepPartialEntity, which rejects an object typed to
    // carry the entity's relation properties — this scalar/FK-only literal
    // assigns directly.
    //
    // The upsert's conflict target is (mcpServerId, flowId) ONLY, so the
    // partial-unique `uq_msf_server_toolname` index (mcpServerId, toolName)
    // WHERE toolName IS NOT NULL escapes the DO UPDATE and raises 23505
    // instead: two concurrent assigns of DIFFERENT flows claiming the SAME
    // toolName both pass the pre-checks above (neither row is persisted yet)
    // and the loser hits the index.
    //
    // The SECOND write closes the other half of that race, which no single
    // table can (mcpserverman-1-2). `uq_msf_server_toolname` arbitrates
    // override-vs-override only; the competing claimant for a name is just as
    // often `McpServerToolsetService.persistReservations`, writing an
    // auto-assigned reservation into `mcp_server_tool_names` from a
    // concurrent tools/list. Nothing spanned the two tables, so an override
    // for flow A and a reservation of the SAME name for flow B could both
    // commit — and `assignToolNames`, which claims overrides first, would
    // then silently suffix flow B to `<name>_2`, the exact client-facing
    // rename reservations exist to prevent. Claiming the override's name in
    // `mcp_server_tool_names` too, in the SAME transaction, makes
    // `uq_mstn_server_toolname` the one arbiter of BOTH kinds of claim: the
    // loser (either side) takes a 23505 instead of a silent rename.
    //
    // Either index can therefore raise the 23505 caught below, and both mean
    // the same thing to the caller — the name is spoken for. Only reachable
    // with an override name: with `toolName: null` neither index applies, so
    // a 23505 there is some other constraint and must surface unchanged.
    //
    // A reservation held by THIS pairing is re-pointed to the override rather
    // than deleted, so the pairing never holds two names at once
    // (`uq_mstn_server_flow` would reject that anyway) and never sits
    // unregistered. Clearing the override drops the row so the flow draws a
    // fresh derived name — an explicit admin act on THAT flow, not the
    // cross-flow reshuffle reservations exist to prevent, and the same
    // observable outcome as the delete this replaces.
    try {
      await this.assignWrite.manager.transaction(async (em) => {
        await em.getRepository(McpServerFlow).upsert(
          {
            mcpServerId,
            flowId,
            kind: assignment.kind,
            toolName: assignment.toolName,
            toolDescription: assignment.toolDescription,
            enabled: assignment.enabled,
          },
          { conflictPaths: ['mcpServerId', 'flowId'] },
        );

        if (assignment.toolName !== null) {
          await em.getRepository(McpServerToolName).upsert({ mcpServerId, flowId, toolName: assignment.toolName }, { conflictPaths: ['mcpServerId', 'flowId'] });
        } else if (clearingOverride) {
          await em.getRepository(McpServerToolName).delete({ mcpServerId, flowId });
        }
      });
    } catch (err) {
      if (assignment.toolName !== null && isUniqueViolation(err)) {
        throw new ConflictException({ code: 'MCP_TOOL_NAME_CONFLICT', message: `toolName '${assignment.toolName}' is already used by another flow on this server.` });
      }
      throw err;
    }

    this.events.emit(MCP_SERVER_EVENTS.FLOW_ASSIGNED, {
      organizationId,
      mcpServerId,
      flowId,
      actorUserId,
      kind: assignment.kind,
      toolName: assignment.toolName,
    });

    return assignment;
  }

  /**
   * `DELETE /:id/flows/:flowId`.
   *
   * Releases the pairing's `mcp_server_tool_names` row ONLY when the removed
   * assignment carried an explicit override, because that row is the
   * override's registry entry (see `assignFlow`). A pairing with no override
   * holds an AUTO-assigned reservation instead, and that one deliberately
   * outlives the assignment — an ALL_EXCEPT flow keeps its advertised name
   * after an EXCLUDE carve-out is lifted, and a re-added SELECTED flow comes
   * back under the name clients already saved.
   *
   * The `affected` check stays the authority on "did this assignment exist"
   * (the pre-read only answers "did it carry an override"), so a lost
   * concurrent double-remove still 404s rather than emitting a second
   * `flow.removed`.
   */
  async removeFlow(organizationId: string, mcpServerId: string, flowId: string, actorUserId: string): Promise<void> {
    await this.getOrgScopedOrThrow(organizationId, mcpServerId);

    const hadOverride = (await this.assignWrite.findOne({ where: { mcpServerId, flowId } }))?.toolName != null;

    await this.assignWrite.manager.transaction(async (em) => {
      const result = await em.getRepository(McpServerFlow).delete({ mcpServerId, flowId });
      if (!result.affected) throw new NotFoundException(`No flow assignment found for flow ${flowId} on this MCP server`);
      if (hadOverride) await em.getRepository(McpServerToolName).delete({ mcpServerId, flowId });
    });

    this.events.emit(MCP_SERVER_EVENTS.FLOW_REMOVED, { organizationId, mcpServerId, flowId, actorUserId });
  }

  /**
   * `GET /:id/eligible-flows`. Every org flow, annotated with whether it CAN
   * be exposed as an MCP tool — `reason` is drawn from
   * `MCP_FLOW_INELIGIBILITY_REASONS` (spec D §15 explicitly has no
   * `PRIVATE_NEEDS_EXPLICIT` variant; a flow's `AccessTypeENUM` visibility is
   * not a gate here) — plus the flow's current assignment on THIS server, if
   * any.
   */
  async eligibleFlows(organizationId: string, mcpServerId: string): Promise<EligibleFlowDTO[]> {
    await this.getOrgScopedOrThrow(organizationId, mcpServerId);

    const [flows, assignments] = await Promise.all([this.flowRead.find({ where: { organizationId } }), this.assignRead.find({ where: { mcpServerId } })]);
    const assignmentByFlow = new Map(assignments.map((a) => [a.flowId, a]));

    const versionIds = [...new Set(flows.map((f) => f.publishedVersionId).filter((id): id is string => !!id))];
    // select projection: `evaluateEligibility` below only reads `flowInterface`
    // (plus the map key `flowVersionId`) — never the full jsonb flow graph.
    const versions = versionIds.length ? await this.versionRead.find({ where: { flowVersionId: In(versionIds) }, select: { flowVersionId: true, flowInterface: true } }) : [];
    const versionById = new Map(versions.map((v) => [v.flowVersionId, v]));

    return flows.map((flow) => {
      const assignment = assignmentByFlow.get(flow.flowId);
      const verdict = this.evaluateEligibility(flow, versionById);
      const { eligible } = verdict;
      const reason = verdict.eligible ? undefined : verdict.reason;
      const reasonDetail = verdict.eligible ? undefined : verdict.detail;
      return {
        flowId: flow.flowId,
        flowName: flow.name,
        eligible,
        ...(reason ? { reason } : {}),
        ...(reasonDetail ? { reasonDetail } : {}),
        ...(assignment ? { assignment: { kind: assignment.kind, toolName: assignment.toolName, toolDescription: assignment.toolDescription, enabled: assignment.enabled } } : {}),
      };
    });
  }

  // ---- clients (M2M OAuth, program D task 10) ------------------------------

  /**
   * `POST /:id/clients`. Verifies the target server belongs to this org
   * FIRST, then delegates to `OAuthClientService.mintConfidentialClient` for
   * a CONFIDENTIAL client_credentials client. The plaintext secret returned
   * here is the ONLY time it is ever available — only its argon2 hash is
   * persisted (see `OAuthClientService.mintConfidentialClient`'s doc).
   */
  async mintClient(organizationId: string, mcpServerId: string, dto: CreateMcpClientDTO, actorUserId: string): Promise<McpClientSecretRevealDTO> {
    await this.getOrgScopedOrThrow(organizationId, mcpServerId);

    const { clientId, clientSecret } = await this.oauthClientService.mintConfidentialClient({
      organizationId,
      mcpServerId,
      clientName: dto.clientName,
      createdBy: actorUserId,
    });

    this.events.emit(MCP_SERVER_EVENTS.CLIENT_CREATED, {
      organizationId,
      mcpServerId,
      actorUserId,
      clientId,
      clientName: dto.clientName,
    });

    return { clientId, clientSecret, clientName: dto.clientName };
  }

  /**
   * `GET /:id/clients`. Metadata only — NEVER secret material. Scoped by
   * BOTH `organizationId` AND `mcpServerId` in the same query (org-filter-
   * guard discipline), then mapped field-by-field so `clientSecretHash`
   * (already `@Exclude`d on the entity) can never leak even if that
   * decorator were ever removed.
   */
  async listClients(organizationId: string, mcpServerId: string): Promise<McpClientResponseDTO[]> {
    await this.getOrgScopedOrThrow(organizationId, mcpServerId);

    const clients = await this.oauthClientRead.find({ where: { organizationId, mcpServerId }, order: { createdAt: 'DESC' } });
    return clients.map((c) => ({
      clientId: c.clientId,
      clientName: c.clientName,
      disabledAt: c.disabledAt,
      lastUsedAt: c.lastUsedAt,
      createdAt: c.createdAt,
    }));
  }

  /**
   * `DELETE /:id/clients/:clientId`. Ownership is checked with a SINGLE
   * query scoped by `clientId` AND `mcpServerId` AND `organizationId` —
   * never a PK-only lookup for an authorization decision. A client that
   * exists but belongs to a different server or a different org 404s the
   * same way an unknown client id would, so this route never reveals
   * whether a foreign client id exists elsewhere.
   */
  async revokeClient(organizationId: string, mcpServerId: string, clientId: string, actorUserId: string): Promise<void> {
    await this.getOrgScopedOrThrow(organizationId, mcpServerId);

    const client = await this.oauthClientRead.findOne({ where: { clientId, mcpServerId, organizationId } });
    if (!client) throw new NotFoundException(`OAuth client ${clientId} not found on this MCP server`);

    await this.oauthClientService.disableClient(clientId);

    this.events.emit(MCP_SERVER_EVENTS.CLIENT_REVOKED, {
      organizationId,
      mcpServerId,
      actorUserId,
      clientId,
    });
  }

  // ---- internals ----------------------------------------------------------

  /**
   * Both eligibility surfaces delegate to `evaluateFlowToolEligibility`, the
   * SAME predicate `McpServerToolsetService.resolveToolset` filters on. Before
   * that was shared, these two answered "published + callable" while the
   * builder additionally required a derivable input schema — so a flow with a
   * stamped interface that no longer derives (a field `type` that fell out of
   * the I/O vocabulary, an ENUM with no values) read back `eligible: true`,
   * accepted an INCLUDE assignment with a 200, and then simply never appeared
   * in `tools/list`. It is now an explicit `SCHEMA_UNDERIVABLE` verdict here
   * and a 422 on assign.
   */
  private evaluateEligibility(flow: Flow, versionById: Map<string, FlowVersion>): FlowToolEligibility {
    return evaluateFlowToolEligibility(flow, versionById.get(flow.publishedVersionId ?? ''));
  }

  /** Throws the same reasons `evaluateEligibility` would report, for the assignFlow INCLUDE path. */
  private async assertCallable(flow: Flow): Promise<void> {
    const version = flow.publishedVersionId ? await this.versionRead.findOne({ where: { flowVersionId: flow.publishedVersionId }, select: { flowVersionId: true, flowInterface: true } }) : undefined;
    const verdict = evaluateFlowToolEligibility(flow, version);
    if (verdict.eligible) return;
    throw new UnprocessableEntityException({
      code: verdict.reason,
      message: ELIGIBILITY_MESSAGES[verdict.reason],
      ...(verdict.detail ? { detail: verdict.detail } : {}),
    });
  }

  private async getOrgScopedOrThrow(organizationId: string, mcpServerId: string, repo: Repository<McpServer> = this.serverRead): Promise<McpServer> {
    const server = await repo.findOne({ where: { mcpServerId, organizationId } });
    if (!server) throw new NotFoundException(`MCP server ${mcpServerId} not found`);
    return server;
  }

  private async orgSlugSet(organizationId: string): Promise<Set<string>> {
    const rows = await this.serverRead.find({ where: { organizationId }, select: { slug: true } });
    return new Set(rows.map((r) => r.slug));
  }

  private toResponseDTO(server: McpServer, toolCount: number): McpServerResponseDTO {
    return {
      mcpServerId: server.mcpServerId,
      organizationId: server.organizationId,
      name: server.name,
      slug: server.slug,
      canonicalUrl: canonicalServerUrl(server.organizationId, server.slug),
      description: server.description,
      mode: server.mode,
      syncTimeoutMs: server.syncTimeoutMs,
      isEnabled: server.isEnabled,
      toolCount,
      createdAt: server.createdAt,
      updatedAt: server.updatedAt,
    };
  }
}
