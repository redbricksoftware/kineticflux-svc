import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsIn, IsInt, IsObject, IsOptional, Max, Min } from 'class-validator';
import { RunTriggerENUM } from '@kineticflux/shared-dto';

/** A run that takes its worker down is started again as often as this, and each time takes the runs beside it down as well (svc-995-03). */
export const MAX_RUN_ATTEMPTS = 10;

export class EnqueueRunRequestDTO {
  @ApiPropertyOptional({
    description: 'Input payload for the run',
    example: {},
    type: 'object',
    additionalProperties: true,
  })
  @IsObject()
  @IsOptional()
  inputs?: object;

  @ApiPropertyOptional({
    enum: RunTriggerENUM,
    enumName: 'RunTriggerENUM',
    description: "How this run was initiated. Defaults to 'API'.",
    example: RunTriggerENUM.API,
  })
  @IsEnum(RunTriggerENUM)
  @IsOptional()
  triggeredBy?: RunTriggerENUM;

  @ApiPropertyOptional({
    description: 'Per-run timeout in seconds; clamped to global ceiling',
    example: 600,
    type: Number,
    maximum: 86_400,
  })
  @IsInt()
  @Min(1)
  @Max(86_400)
  @IsOptional()
  timeoutSeconds?: number;

  @ApiPropertyOptional({
    description: 'Maximum retry attempts including the first. Without it, a test run is not retried automatically: a failure is reported at once.',
    example: 3,
    type: Number,
    maximum: MAX_RUN_ATTEMPTS,
  })
  @IsInt()
  @Min(1)
  @Max(MAX_RUN_ATTEMPTS)
  @IsOptional()
  maxRetries?: number;

  @ApiPropertyOptional({
    enum: ['test', 'prod'],
    description: "Which version to run. 'prod' uses publishedVersionId (default); 'test' uses draftVersionId.",
    example: 'prod',
    type: String,
  })
  @IsOptional()
  @IsIn(['test', 'prod'])
  mode?: 'test' | 'prod';
}
