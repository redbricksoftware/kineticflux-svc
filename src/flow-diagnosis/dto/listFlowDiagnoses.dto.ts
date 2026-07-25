import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsInt, IsOptional } from 'class-validator';

/**
 * limit deliberately has NO @Min/@Max here — this endpoint CLAMPS an
 * out-of-range value (DiagnosisQueryService.listForFlow) rather than
 * rejecting it with a 400, unlike ListRunsQueryDTO's reject-based Max(200).
 * @IsInt() still rejects non-numeric garbage (e.g. ?limit=abc → NaN).
 */
export class ListFlowDiagnosesQueryDTO {
  @ApiPropertyOptional({
    description: 'Max rows to return; out-of-range values are clamped to 1-50 (default 10) rather than rejected. Must be an integer — non-numeric values are rejected with a 400.',
    example: 10,
    type: Number,
  })
  @Transform(({ value }) => (value === undefined || value === null ? undefined : Number(value)))
  @IsInt()
  @IsOptional()
  limit?: number;
}
