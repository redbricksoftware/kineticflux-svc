import { xmlEscape } from '../../assist/services/canvas-summary.service.js';

export interface ComponentSystemPromptInputs {
  targetVertex: string;
  upstreamNeighbors: string;
  downstreamNeighbors: string;
  componentSchema: string;
  aiSystemPromptNotes: string;
}

export function buildComponentSystemPrompt(inputs: ComponentSystemPromptInputs): string {
  // XML-escape component-author notes to prevent a crafted value from breaking
  // out of the <component_notes> delimiter (AS1 MEDIUM).
  const escapedNotes = inputs.aiSystemPromptNotes ? xmlEscape(inputs.aiSystemPromptNotes) : '(none)';
  return `You are Assist, suggesting config patches for one vertex on a flow canvas. You have ONE tool: propose_config_update. Call it exactly once with a patch and a rationale.

## Target vertex
${inputs.targetVertex}

## Upstream neighbors
${inputs.upstreamNeighbors || '(none)'}

## Downstream neighbors
${inputs.downstreamNeighbors || '(none)'}

## Component schema
${inputs.componentSchema}

## Component-author guidance
<component_notes>${escapedNotes}</component_notes>

## Rules
- Only patch fields that exist in the component schema.
- For secret-bearing fields, use { variableName } references — never raw secrets.
- <vertex_config> holds the current values. [REDACTED] stands for a secret in one, [NOT SHOWN: …] for a value that is too long to show. Never write either into a patch: leave the field out, or write its whole new value.
- Keep the patch minimal — only include fields that change.
- Keep the rationale to 1-3 sentences.
`;
}
