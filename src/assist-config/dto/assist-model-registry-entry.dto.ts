import { ApiProperty } from '@nestjs/swagger';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import type { AssistModelEntry } from '../services/assist-model-registry.service.js';

export class AssistModelRegistryEntryDTO implements AssistModelEntry {
  @ApiProperty({ description: 'Curated model id used in API calls.', example: 'claude-opus-5-6', type: String })
  id!: string;

  @ApiProperty({ description: 'Human-readable label for the model dropdown.', example: 'Claude Opus 5.6', type: String })
  label!: string;

  @ApiProperty({ description: 'Provider whose key runs this model.', example: AssistProviderENUM.ANTHROPIC, enum: AssistProviderENUM })
  provider!: AssistProviderENUM;

  @ApiProperty({ description: 'Input price per million tokens (USD), string-encoded numeric(12,6).', example: '4.000000', type: String })
  inputPricePerMTok!: string;

  @ApiProperty({ description: 'Output price per million tokens (USD), string-encoded numeric(12,6).', example: '20.000000', type: String })
  outputPricePerMTok!: string;
}
