import { ApiPropertyOptional } from '@nestjs/swagger';
import { Flow } from '@kineticflux/shared-dto';

/**
 * Response shape of the routes that save a graph. Identical to Flow except
 * adds a one-time `triggerSecrets` envelope when the graph introduced new
 * webhook trigger vertices. The plaintext is reveal-once — subsequent
 * GETs never carry it. Omitted entirely when no new secrets were generated
 * (keeps metadata-only PATCH responses byte-identical to today).
 */
export class FlowWithTriggerSecretsDTO extends Flow {
  @ApiPropertyOptional({
    description:
      'One-time plaintext trigger secrets, keyed by vertexId. Each entry may contain `signingSecret` and/or `pollingSecret`. Present only on saves that introduce new webhook trigger vertices. Clients must capture immediately; values are never returned again on subsequent reads.',
    type: 'object',
    additionalProperties: {
      type: 'object',
      properties: {
        signingSecret: { type: 'string', nullable: true },
        pollingSecret: { type: 'string', nullable: true },
      },
    },
    nullable: true,
  })
  triggerSecrets?: Record<string, { signingSecret?: string; pollingSecret?: string }>;
}

/** Adds the plaintexts to the answer, keyed by vertexId, or nothing when there are none. */
export function withTriggerSecrets<T extends object>(answer: T, secrets: ReadonlyArray<{ vertexId: string; signingSecret?: string; pollingSecret?: string }>): T & Pick<FlowWithTriggerSecretsDTO, 'triggerSecrets'> {
  if (secrets.length === 0) return answer;
  return Object.assign(answer, { triggerSecrets: Object.fromEntries(secrets.map(({ vertexId, signingSecret, pollingSecret }) => [vertexId, { signingSecret, pollingSecret }])) });
}
