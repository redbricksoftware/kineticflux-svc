import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsIn, IsInt, IsObject, IsOptional, Min } from 'class-validator';
import { RunTriggerENUM } from '@kineticflux/shared-dto';

export class EnqueueRunRequestDTO {
  @ApiPropertyOptional({
    description: 'Input payload for the run',
    example: {},
  })
  @IsObject()
  @IsOptional()
  inputs?: object;

  @ApiPropertyOptional({
    enum: RunTriggerENUM,
    description: "How this run was initiated. Defaults to 'API'.",
  })
  @IsEnum(RunTriggerENUM)
  @IsOptional()
  triggeredBy?: RunTriggerENUM;

  @ApiPropertyOptional({
    description: 'Per-run timeout in seconds; clamped to global ceiling',
  })
  @IsInt()
  @Min(1)
  @IsOptional()
  timeoutSeconds?: number;

  @ApiPropertyOptional({
    description: 'Maximum retry attempts including the first',
    example: 3,
  })
  @IsInt()
  @Min(1)
  @IsOptional()
  maxRetries?: number;

  @ApiPropertyOptional({
    enum: ['test', 'prod'],
    description: "Which version to run. 'prod' uses publishedVersionId (default); 'test' uses draftVersionId.",
  })
  @IsOptional()
  @IsIn(['test', 'prod'])
  mode?: 'test' | 'prod';
}
