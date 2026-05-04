import { randomUUID } from 'node:crypto';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';
import { AssistStreamService, SseSink } from '../../assist/services/assist-stream.service';
import { proposeConfigUpdateTool } from '../tools/propose-config-update.tool';
import { buildComponentSystemPrompt } from '../prompts/component-system-prompt.template';

/**
 * Ephemeral per-vertex Assist surface. Drives a single LLM turn and emits ONE
 * proposal (tool-call + tool-result + done) via SSE. NOT persisted —
 * `assist_conversation` / `assist_message` rows are reserved for the panel
 * surface.
 *
 * The dispatch loop runs at most twice: if the model proposes a patch with
 * field names that don't exist on the manifest, we feed the validation error
 * back into a follow-up turn so the model can self-correct. Two attempts
 * total — third attempt would burn tokens for diminishing returns.
 */
interface FlowsServiceLike {
  getById: (
    orgId: string,
    flowId: string,
  ) => Promise<{ id: string; data: unknown; basedOnTemplateId?: string | null }>;
}

interface ComponentManifestLike {
  componentId: string;
  displayName: string;
  assistEnabled?: boolean;
  inputs: ReadonlyArray<{ name: string; type: string }>;
  outputs: ReadonlyArray<{ name: string; type: string }>;
}

interface ComponentsServiceLike {
  listManifests: () => ReadonlyArray<ComponentManifestLike>;
}

interface ComponentAIMetadataServiceLike {
  resolveForComponent: (
    id: string,
  ) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }>;
}

interface FlowNodeLike {
  id: string;
  type?: string;
  data?: { componentId?: string; config?: Record<string, unknown> } & Record<string, unknown>;
}

interface FlowEdgeLike {
  source: string;
  target: string;
}

interface FlowGraphLike {
  nodes?: FlowNodeLike[];
  edges?: FlowEdgeLike[];
}

const COMPONENT_ASSIST_MODEL = 'claude-opus-4-7';
const MAX_VALIDATION_RETRIES = 2;

@Injectable()
export class ComponentAssistService {
  private anthropic?: Anthropic;

  constructor(
    private readonly stream: AssistStreamService,
    @Inject('FlowsService') private readonly flowsService: FlowsServiceLike,
    @Inject('ComponentsService') private readonly componentsService: ComponentsServiceLike,
    @Inject('ComponentAIMetadataService')
    private readonly componentAiMetadataService: ComponentAIMetadataServiceLike,
  ) {}

  /** Test seam — inject a mocked client. NEVER call from production paths. */
  setAnthropicClientForTest(client: unknown): void {
    this.anthropic = client as Anthropic;
  }

  private getClient(): Anthropic {
    return this.anthropic ?? (this.anthropic = new Anthropic());
  }

  async stream$(
    orgId: string,
    flowId: string,
    vertexId: string,
    userPrompt: string,
    sink: SseSink,
  ): Promise<void> {
    // 1. Load flow (cross-org → 404 surfaces here through FlowService.findOne).
    const flow = await this.flowsService.getById(orgId, flowId);
    const graph = (flow.data as FlowGraphLike) ?? { nodes: [], edges: [] };
    const nodes = graph.nodes ?? [];
    const edges = graph.edges ?? [];

    // 2. Find target node — FlowGraph uses `nodes`/`edges` per the T20 fix.
    const target = nodes.find((n) => n.id === vertexId);
    if (!target) throw new NotFoundException(`vertex ${vertexId} not found`);

    const componentId =
      typeof target.data?.componentId === 'string' ? target.data.componentId : undefined;
    if (!componentId) throw new NotFoundException(`vertex ${vertexId} has no componentId`);

    // 3. Resolve manifest. Missing manifest OR assistEnabled=false → 404.
    const manifest = this.componentsService
      .listManifests()
      .find((m) => m.componentId === componentId);
    if (!manifest) throw new NotFoundException(`component ${componentId} not found`);
    if (manifest.assistEnabled === false) {
      throw new NotFoundException(`component ${componentId} does not support Assist`);
    }

    // 4. Build neighbor lists.
    const upstreamIds = new Set(edges.filter((e) => e.target === vertexId).map((e) => e.source));
    const downstreamIds = new Set(edges.filter((e) => e.source === vertexId).map((e) => e.target));
    const upstream = nodes.filter((n) => upstreamIds.has(n.id));
    const downstream = nodes.filter((n) => downstreamIds.has(n.id));

    // 5. Resolve component-author AI metadata.
    const aiMeta = await this.componentAiMetadataService.resolveForComponent(componentId);

    // 6. Build the popover system prompt.
    const targetCfg = target.data?.config ?? {};
    const systemPrompt = buildComponentSystemPrompt({
      targetVertex: `${target.id} [${componentId}] config: ${JSON.stringify(targetCfg)}`,
      upstreamNeighbors: upstream
        .map((n) => `- ${n.id} [${n.data?.componentId ?? n.type ?? '?'}]`)
        .join('\n'),
      downstreamNeighbors: downstream
        .map((n) => `- ${n.id} [${n.data?.componentId ?? n.type ?? '?'}]`)
        .join('\n'),
      componentSchema: `Inputs: ${JSON.stringify(manifest.inputs)}\nOutputs: ${JSON.stringify(manifest.outputs)}`,
      aiSystemPromptNotes: aiMeta.aiSystemPromptNotes ?? '',
    });

    const messageId = randomUUID();
    const validFieldNames = manifest.inputs.map((i) => i.name);

    // 7. Validation-retry loop (max 2 attempts).
    let lastError: string | null = null;
    for (let attempt = 0; attempt < MAX_VALIDATION_RETRIES; attempt++) {
      const userTurnText =
        userPrompt + (lastError ? `\n\nPrevious attempt failed: ${lastError}` : '');
      const messages = [{ role: 'user', content: userTurnText }];

      const llmStream = this.getClient().messages.stream({
        model: COMPONENT_ASSIST_MODEL,
        max_tokens: 1024,
        system: [{ type: 'text', text: systemPrompt }] as never,
        tools: [
          {
            name: proposeConfigUpdateTool.name,
            description: proposeConfigUpdateTool.description,
            input_schema: {
              type: 'object',
              properties: {
                patch: { type: 'object' },
                rationale: { type: 'string' },
              },
              required: ['patch', 'rationale'],
            },
          },
        ] as never,
        messages: messages as never,
      });

      let proposedPatch: Record<string, unknown> | null = null;
      let proposedRationale = '';
      let toolUseId = '';

      for await (const ev of llmStream as AsyncIterable<{
        type: string;
        [k: string]: unknown;
      }>) {
        if (
          ev.type === 'content_block_start' &&
          (ev.content_block as { type: string }).type === 'tool_use'
        ) {
          const tu = ev.content_block as {
            id: string;
            name: string;
            input: { patch?: Record<string, unknown>; rationale?: string };
          };
          if (tu.name === proposeConfigUpdateTool.name) {
            toolUseId = tu.id;
            proposedPatch = tu.input.patch ?? null;
            proposedRationale = tu.input.rationale ?? '';
          }
        }
      }

      if (!proposedPatch) {
        lastError = 'No proposal returned. Call propose_config_update.';
        continue;
      }

      // Validate every patch key against the manifest's input names.
      const invalid = Object.keys(proposedPatch).filter((k) => !validFieldNames.includes(k));
      if (invalid.length > 0) {
        lastError = `Invalid field names: ${invalid.join(', ')}. Only these are valid: ${validFieldNames.join(', ')}.`;
        continue;
      }

      // Success — emit tool-call + tool-result + done and return.
      this.stream.emitToolCall(
        sink,
        messageId,
        toolUseId,
        AssistToolNameENUM.PROPOSE_CONFIG_UPDATE,
        { patch: proposedPatch, rationale: proposedRationale },
      );
      this.stream.emitToolResult(sink, messageId, toolUseId, {
        patch: proposedPatch,
        rationale: proposedRationale,
      });
      this.stream.emitDone(sink, messageId);
      return;
    }

    // Both attempts failed — surface the last validation error and close.
    this.stream.emitError(
      sink,
      messageId,
      'invalid_proposal',
      lastError ?? 'Validation failed',
    );
    this.stream.emitDone(sink, messageId);
  }
}
