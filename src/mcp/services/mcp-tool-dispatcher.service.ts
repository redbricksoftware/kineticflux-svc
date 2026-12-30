import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { z, ZodObject, ZodType } from 'zod';
import type { Request } from 'express';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition, AssistToolContext, AssistToolServices } from '../../assist/tools/types.js';
import { evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';
import { RequestUser } from '../../auth/decorators/user.decorator.js';
import { McpAuditService } from './mcp-audit.service.js';
import { redactForbiddenValues } from '../shared/outputSecretScan.js';
import { hideSecretsInValue } from '../../assist/tools/mutation/config-secrets.js';

export const MCP_TOOLS_TOKEN = 'MCP_TOOLS';
export const MCP_TOOL_SERVICES_TOKEN = 'MCP_TOOL_SERVICES';

/** What the tools that are offered over MCP use. A service that is missing here fails the build. */
export type McpToolServices = Pick<AssistToolServices, 'components' | 'flows' | 'templates' | 'secretRefs' | 'componentAiMetadata' | 'connectorInstances' | 'connectorRegistry' | 'runsQuery' | 'runInspector'>;

/**
 * Tools whose keys come from a manifest or from the data of a run. There `value` is an ordinary word,
 * as in the default of an input, so a value is judged by all the names around it. In every other
 * result our code picks the keys, and one named `value` or `secret` is a mistake.
 */
const KEYS_FROM_ELSEWHERE: ReadonlySet<AssistToolNameENUM> = new Set([AssistToolNameENUM.GET_COMPONENT_SCHEMA, AssistToolNameENUM.GET_CREDENTIAL_SCHEMA, AssistToolNameENUM.GET_VERTEX_OUTPUT, AssistToolNameENUM.GET_RUN_ERROR]);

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
    @Inject(MCP_TOOL_SERVICES_TOKEN) private readonly toolServices: McpToolServices,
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

  async dispatch(req: Pick<Request, 'user'>, params: { name: string; arguments?: Record<string, unknown> }, signal?: AbortSignal): Promise<McpCallResult> {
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

    try {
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
        services: this.toolServices as AssistToolServices,
        signal,
      };
      const result = await tool.handler(parsed.data, ctx);
      const output = this.withoutSecrets(tool.name, result);
      this.audit.record({ userId: user.sub, organizationId: orgId, toolName: tool.name, outcome: 'success', durationMs: Date.now() - started });
      return { isError: false, content: [{ type: 'text', text: JSON.stringify(output) }] };
    } catch (err) {
      const errorId = randomUUID();
      this.logger.error(`MCP tool '${tool.name}' threw. errorId=${errorId}`, err instanceof Error ? err.stack : String(err));
      this.audit.record({ userId: user.sub, organizationId: orgId, toolName: tool.name, outcome: 'internal_error', durationMs: Date.now() - started, errorId });
      return serverError('internal error', { kind: 'internal', errorId });
    }
  }

  private withoutSecrets(toolName: AssistToolNameENUM, result: unknown): unknown {
    // As the client gets it: dates as text, and an object that contains itself refused.
    const hidden = hideSecretsInValue(JSON.parse(JSON.stringify(result ?? null)));
    if (KEYS_FROM_ELSEWHERE.has(toolName)) return hidden;
    const { sanitized, redactions } = redactForbiddenValues(hidden);
    for (const { path, detector } of redactions) this.logger.warn(`MCP tool '${toolName}': value at '${path}' withheld (detector=${detector})`);
    return sanitized;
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
