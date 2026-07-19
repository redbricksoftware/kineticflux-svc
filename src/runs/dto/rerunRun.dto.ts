import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsObject, IsOptional } from 'class-validator';
import { RerunInputModeENUM, RerunVersionModeENUM } from '@kineticflux/shared-dto';

export class RerunRunRequestDTO {
  @ApiPropertyOptional({ description: 'Override the original run inputs (API-only escape hatch; the UI never sends it). Omit to honor inputMode.', type: 'object', additionalProperties: true })
  @IsObject()
  @IsOptional()
  inputs?: object;

  @ApiPropertyOptional({ enum: RerunInputModeENUM, enumName: 'RerunInputModeENUM', description: 'ORIGINAL replays stored inputs; NONE runs without input (rejected when the flow requires input). Default: ORIGINAL when stored inputs exist, else NONE.' })
  @IsEnum(RerunInputModeENUM)
  @IsOptional()
  inputMode?: RerunInputModeENUM;

  @ApiPropertyOptional({ enum: RerunVersionModeENUM, enumName: 'RerunVersionModeENUM', description: 'CURRENT runs the latest published version; ORIGINAL replays the immutable snapshot this run executed. Default: CURRENT.' })
  @IsEnum(RerunVersionModeENUM)
  @IsOptional()
  versionMode?: RerunVersionModeENUM;
}
