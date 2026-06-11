import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { z, ZodObject, ZodType } from 'zod';
import type { Request } from 'express';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition, AssistToolContext, AssistToolServices } from '../../assist/tools/types.js';
import { isSensitiveKey, looksLikeSecret } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';
import { RequestUser } from '../../auth/decorators/user.decorator.js';
import { McpAuditService } from './mcp-audit.service.js';

export const MCP_TOOLS_TOKEN = 'MCP_TOOLS';
export const MCP_TOOL_SERVICES_TOKEN = 'MCP_TOOL_SERVICES';

interface MembershipServiceLike {
  isMember(userId: string, organizationId: string): Promise<boolean>;
}
interface FlowsServiceLike {
  getOwningOrgId(flowId: string): Promise<string | null>;
}

export interface McpListedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpCallResult {
  content?: Array<{ type: 'text'; text: string }>;
  isError: boolean;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

/**
 * Keys that must never appear in MCP tool output. Any hit causes the
 * dispatcher to short-circuit with an internal_error rather than leak
 * sensitive data to the MCP client.
 *
 * Conservative set — we intentionally omit `key` and `authorization`:
 *   - `key`           — too generic; catalog tools return component input
 *                       descriptors where `key` means "input field name"
 *                       (e.g. the `key` property on get_credential_schema /
 *                       get_component_schema field descriptors holds an
 *                       identifier string like "apiKey" or "spaceId", NOT
 *                       the secret value itself). These descriptor-structural
 *                       key names are carved out via DESCRIPTOR_KEY_EXEMPTIONS
 *                       rather than defeating the full isSensitiveKey net.
 *   - `authorization` — too generic; headers/policies can surface this
 *                       innocuously (e.g. OAuth scope names).
 * If future tools are added that carry these fields with sensitive meaning,
 * revisit then with a focused audit of all mcpReadOnly handler outputs.
 *
 * `bearer` and `accessToken` added (AS1 W10): bearer-token patterns and
 * camelCase access-token fields are a common credential shape in OAuth tool
 * responses.
 */
const FORBIDDEN_OUTPUT_KEYS = new Set(['value', 'secret', 'plaintext', 'password', 'token', 'apiKey', 'credential', 'bearer', 'accessToken']);

/**
 * Descriptor-structural property names exempted from the isSensitiveKey check.
 *
 * These two names are the ONLY ones that caused H47/svc-20-F1 over-blocking:
 *   - `key`      — every field descriptor in get_credential_schema /
 *                  get_component_schema output has a property literally named
 *                  `key` that holds a field IDENTIFIER (e.g. "apiKey",
 *                  "spaceId"), not a secret value.
 *   - `fieldKey` — requiredWhen descriptor (e.g. `{ fieldKey: 'authMode' }`)
 *                  names the controlling field, not a credential.
 *
 * isSensitiveKey segments both on camelCase/snake boundaries and flags them
 * because their segments include 'key'. The exemption is deliberately minimal:
 * ONLY these two structural descriptor names. Any other sensitive-named key
 * in tool output (refreshToken, clientSecret, access_token, private_key, …)
 * is still caught by isSensitiveKey.
 *
 * To extend: add a name here ONLY if it is a schema/descriptor structural
 * property (never carries a credential value) AND isSensitiveKey trips on it.
 */
const DESCRIPTOR_KEY_EXEMPTIONS = new Set(['key', 'fieldKey']);

function deepScanForbiddenKeys(value: unknown, seen: WeakSet<object> = new WeakSet()): string | null {
  // ASMISC-10: also flag secret-SHAPED string LEAF VALUES, not just key names.
  // A tool returning `{ result: 'sk-ant-api03-…' }` (non-sensitive key, secret
  // value) previously passed the key-only scan. Mirror redactSecretsDeep's
  // value-pattern check (looksLikeSecret) so the MCP output gate blocks it too.
  if (typeof value === 'string') return looksLikeSecret(value) ? '<secret-shaped value>' : null;
  if (value === null || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const v of value) {
      const hit = deepScanForbiddenKeys(v, seen);
      if (hit) return hit;
    }
    return null;
  }
  for (const k of Object.keys(value)) {
    // Primary: exact-case membership in the known-bad set.
    // Secondary: camelCase/UPPER/snake segment matching via isSensitiveKey
    //   catches variants the Set misses: access_token, refreshToken,
    //   refresh_token, id_token, client_secret, clientSecret, Token (title-case),
    //   APIKey, ACCESSTOKEN, oauth2Token, private_key, secretKey, etc.
    //   DESCRIPTOR_KEY_EXEMPTIONS carves out structural schema property names
    //   (`key`, `fieldKey`) that isSensitiveKey would otherwise flag but that
    //   hold field IDENTIFIERS, not credential values (H47 / svc-20-F1).
    if (FORBIDDEN_OUTPUT_KEYS.has(k) || (!DESCRIPTOR_KEY_EXEMPTIONS.has(k) && isSensitiveKey(k))) return k;
    const hit = deepScanForbiddenKeys((value as Record<string, unknown>)[k], seen);
    if (hit) return hit;
  }
  return null;
}

/**
 * Convert a tool's wrapped Zod schema into the JSON Schema advertised to MCP
 * clients. Uses Zod 4's native `z.toJSONSchema`, which reflects the REAL
 * property types (string/uuid/enum/etc.) and `required` set rather than the
 * old hand-rolled stub that flattened every field to `{ type: 'string' }` and,
 * worse, fell back to `additionalProperties: true` for any non-ZodObject —
 * advertising an open-ended schema that hid the required `organizationId`
 * argument from clients (and from their argument validators). `target` is
 * pinned to draft-07 for the broadest MCP-client compatibility.
 */
function zodToJsonSchema(schema: ZodType<unknown>): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-7' });
}

@Injectable()
export class McpToolDispatcher {
  private readonly logger = new Logger(McpToolDispatcher.name);

  constructor(
    private readonly audit: McpAuditService,
    @Inject(MCP_TOOLS_TOKEN) private readonly tools: ReadonlyArray<AssistToolDefinition>,
    @Inject(MCP_TOOL_SERVICES_TOKEN) private readonly toolServices: AssistToolServices,
    @Inject('MembershipService') private readonly membership: MembershipServiceLike,
    @Inject('FlowsService') private readonly flows: FlowsServiceLike,
  ) {}

  validateRegistry(): void {
    for (const t of this.tools) {
      if (t.mcpReadOnly !== true) continue;
      if (!t.mcpPermissions) throw new Error(`MCP registry invariant: tool '${t.name}' is mcpReadOnly but missing mcpPermissions`);
      if (!t.mcpExtraInputSchema) throw new Error(`MCP registry invariant: tool '${t.name}' is mcpReadOnly but missing mcpExtraInputSchema`);
    }
  }

  listForMcp(): McpListedTool[] {
    return this.tools
      .filter((t) => t.mcpReadOnly === true)
      .map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: zodToJsonSchema(this.wrap(t)),
      }));
  }

  /**
   * Combine a tool's canvas `inputSchema` with its MCP-only
   * `mcpExtraInputSchema` (org/flow scoping). When both are ZodObjects we MERGE
   * their shapes via `.extend` so the advertised JSON schema is a single flat
   * object with one `properties` map and one `required` list — what MCP clients
   * expect. (`.and()` produced a ZodIntersection that serializes to `allOf`,
   * which many MCP clients don't surface as named arguments.) Strictness of the
   * base is preserved, so unknown args are still rejected at dispatch time. We
   * fall back to `.and()` only when `inputSchema` is not a ZodObject.
   */
  private wrap(t: AssistToolDefinition): ZodType<unknown> {
    if (!t.mcpExtraInputSchema) return t.inputSchema;
    if (t.inputSchema instanceof ZodObject) {
      return t.inputSchema.extend(t.mcpExtraInputSchema.shape);
    }
    return t.inputSchema.and(t.mcpExtraInputSchema);
  }

  async dispatch(req: Pick<Request, 'user'>, params: { name: string; arguments?: Record<string, unknown> }): Promise<McpCallResult> {
    const started = Date.now();
    const user = (req as { user?: RequestUser }).user;
    const args = params.arguments ?? {};

    const tool = this.tools.find((t) => (t.name as string) === params.name && t.mcpReadOnly === true);
    if (!tool) {
      this.audit.record({ userId: user?.sub ?? '', organizationId: null, toolName: params.name, outcome: 'not_found', durationMs: Date.now() - started });
      return notFound(`unknown tool: ${params.name}`);
    }

    const parsed = this.wrap(tool).safeParse(args);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      this.audit.record({ userId: user?.sub ?? '', organizationId: null, toolName: tool.name, outcome: 'invalid_params', durationMs: Date.now() - started });
      return invalidParams(issues);
    }

    const orgId = (parsed.data as { organizationId: string }).organizationId;
    const flowId = (parsed.data as { flowId?: string }).flowId;

    if (!user) return this.deny(tool.name, null, started);

    const required = Array.isArray(tool.mcpPermissions) ? tool.mcpPermissions : [tool.mcpPermissions as PermissionENUM];
    const hasPerm = evaluateUserPermissions(user, orgId, { requireAll: required });
    if (!hasPerm) return this.deny(tool.name, orgId, started, user.sub);

    const isMember = await this.membership.isMember(user.sub, orgId);
    if (!isMember) return this.deny(tool.name, orgId, started, user.sub);

    if (flowId !== undefined) {
      const owningOrg = await this.flows.getOwningOrgId(flowId);
      if (owningOrg !== orgId) return this.deny(tool.name, orgId, started, user.sub);
    }

    const ctx: AssistToolContext = {
      organizationId: orgId,
      actorUserId: user.sub,
      flowId: flowId ?? '',
      conversationId: '',
      messageId: '',
      workingFlowData: { nodes: [], edges: [] },
      emit: () => undefined,
      services: this.toolServices,
    };

    try {
      const result = await tool.handler(parsed.data, ctx);
      const leaked = deepScanForbiddenKeys(result);
      if (leaked) {
        const errorId = randomUUID();
        this.logger.error(`MCP tool '${tool.name}' output contained forbidden key '${leaked}'. errorId=${errorId}`);
        this.audit.record({ userId: user.sub, organizationId: orgId, toolName: tool.name, outcome: 'internal_error', durationMs: Date.now() - started, errorId });
        return serverError('internal error', { kind: 'internal', errorId });
      }
      this.audit.record({ userId: user.sub, organizationId: orgId, toolName: tool.name, outcome: 'success', durationMs: Date.now() - started });
      return { isError: false, content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (err) {
      const errorId = randomUUID();
      this.logger.error(`MCP tool '${tool.name}' threw. errorId=${errorId}`, err instanceof Error ? err.stack : String(err));
      this.audit.record({ userId: user.sub, organizationId: orgId, toolName: tool.name, outcome: 'internal_error', durationMs: Date.now() - started, errorId });
      return serverError('internal error', { kind: 'internal', errorId });
    }
  }

  private deny(toolName: string, orgId: string | null, started: number, userId = ''): McpCallResult {
    this.audit.record({ userId, organizationId: orgId, toolName, outcome: 'forbidden', durationMs: Date.now() - started });
    return serverError('forbidden', { kind: 'forbidden' });
  }
}

function notFound(message: string): McpCallResult {
  return { isError: true, error: { code: -32601, message } };
}
function invalidParams(message: string): McpCallResult {
  return { isError: true, error: { code: -32602, message } };
}
function serverError(message: string, data: Record<string, unknown>): McpCallResult {
  return { isError: true, error: { code: -32000, message, data } };
}
