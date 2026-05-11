import { ApiPropertyOptional } from '@nestjs/swagger';
import { Flow } from '@kineticflux/shared-dto';

/**
 * Write-path response shape for PATCH /flows/:id. Identical to Flow except
 * adds a one-time `triggerSecrets` envelope when the patch introduced new
 * webhook trigger vertices. The plaintext is reveal-once — subsequent
 * GETs never carry it. Omitted entirely when no new secrets were generated
 * (keeps metadata-only PATCH responses byte-identical to today).
 */
export class FlowWithTriggerSecretsDTO extends Flow {
  @ApiPropertyOptional({
    description:
      'One-time plaintext HMAC signing secrets, keyed by vertexId. Present only on saves that introduce new webhook trigger vertices. Clients must capture immediately; the value is never returned again on subsequent reads.',
    type: 'object',
    additionalProperties: { type: 'string' },
    nullable: true,
  })
  triggerSecrets?: Record<string, string>;
}
