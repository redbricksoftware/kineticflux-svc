import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { GRAPH_PAYLOAD_MAX_JSON_BYTES, GRAPH_PAYLOAD_MAX_NODES, MaxJsonSize, type FlowGraph } from '@kineticflux/shared-dto';
import type { UpgradeDecision } from '@kineticflux/shared-dto/upgrade';
import { ArrayMaxSize, IsArray, IsObject, IsOptional, IsString, ValidateBy } from 'class-validator';

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isDecision = (value: unknown): boolean => isRecord(value) && ('value' in value || value.keep === true);

const EachValue = (is: (value: unknown) => boolean, message: string): PropertyDecorator => ValidateBy({ name: 'eachValue', validator: { validate: (value: unknown) => isRecord(value) && Object.values(value).every(is), defaultMessage: () => message } });

export class ComponentUpgradeDTO {
  @ApiProperty({ description: 'The graph on the canvas, also when it is not saved. Nothing is saved here.', type: 'object', additionalProperties: true })
  @IsObject()
  @MaxJsonSize(GRAPH_PAYLOAD_MAX_JSON_BYTES)
  graph!: FlowGraph;

  @ApiPropertyOptional({ description: 'Update these steps only. Omit for all.', type: [String], example: ['4d1f'] })
  @IsArray()
  @ArrayMaxSize(GRAPH_PAYLOAD_MAX_NODES)
  @IsString({ each: true })
  @IsOptional()
  nodeIds?: string[];

  @ApiPropertyOptional({
    description: 'The answers to the `questions` of an earlier call, by step and input: `{ value }`, or `{ keep: true }` to leave a wire or an empty field as it is.',
    type: 'object',
    additionalProperties: true,
    example: { '4d1f': { price: { value: '19.99' } } },
  })
  @EachValue((step) => isRecord(step) && Object.values(step).every(isDecision), 'decisions must hold { value } or { keep: true } by step and input')
  @MaxJsonSize(GRAPH_PAYLOAD_MAX_JSON_BYTES)
  @IsOptional()
  decisions?: Record<string, Record<string, UpgradeDecision>>;

  @ApiPropertyOptional({
    description: 'For steps without a version: `current` when the step was made with the live version, `first` when it is of version 1.',
    type: 'object',
    additionalProperties: { type: 'string', enum: ['current', 'first'] },
    example: { '4d1f': 'current' },
  })
  @EachValue((step) => step === 'current' || step === 'first', "unstamped must hold 'current' or 'first' by step")
  @IsOptional()
  unstamped?: Record<string, 'current' | 'first'>;
}
