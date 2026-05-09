import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsArray, IsEnum, IsISO8601, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';

const csvToEnum =
  <T extends string>(_allowed: readonly T[]) =>
  ({ value }: { value: unknown }): T[] | undefined => {
    if (value === undefined || value === null) return undefined;
    if (Array.isArray(value)) return value as T[];
    if (typeof value !== 'string') return undefined;
    // Validate later via @IsEnum — here we just project the CSV to T[].
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean) as T[];
  };

const toIntOrUndefined = ({ value }: { value: unknown }): number | undefined => (value === undefined || value === null || value === '' ? undefined : Number(value));

const ACK_VALUES = ['unacked', 'acked', 'all'] as const;
const RESOLVED_VALUES = ['unresolved', 'resolved', 'all'] as const;
type AckValue = (typeof ACK_VALUES)[number];
type ResolvedValue = (typeof RESOLVED_VALUES)[number];

export class ListAlertsQueryDTO {
  @ApiPropertyOptional({
    description: 'Comma-separated list of severities to include.',
    enum: AlertSeverityENUM,
    isArray: true,
  })
  @Transform(csvToEnum(Object.values(AlertSeverityENUM)))
  @IsOptional()
  @IsArray()
  @IsEnum(AlertSeverityENUM, { each: true })
  severity?: AlertSeverityENUM[];

  @ApiPropertyOptional({
    description: 'Comma-separated list of source kinds to include.',
    enum: AlertSourceENUM,
    isArray: true,
  })
  @Transform(csvToEnum(Object.values(AlertSourceENUM)))
  @IsOptional()
  @IsArray()
  @IsEnum(AlertSourceENUM, { each: true })
  source?: AlertSourceENUM[];

  @ApiPropertyOptional({
    description: 'Comma-separated list of alert kinds to include.',
    enum: AlertKindENUM,
    isArray: true,
  })
  @Transform(csvToEnum(Object.values(AlertKindENUM)))
  @IsOptional()
  @IsArray()
  @IsEnum(AlertKindENUM, { each: true })
  kind?: AlertKindENUM[];

  @ApiPropertyOptional({ description: 'Inclusive lower bound on createdAt (ISO).', example: '2026-05-09T11:00:00Z', type: String, format: 'date-time' })
  @IsISO8601()
  @IsOptional()
  since?: string;

  @ApiPropertyOptional({ description: 'Inclusive upper bound on createdAt (ISO).', example: '2026-05-09T12:00:00Z', type: String, format: 'date-time' })
  @IsISO8601()
  @IsOptional()
  until?: string;

  @ApiPropertyOptional({ description: 'Ack filter.', enum: ACK_VALUES, example: 'unacked' })
  @IsIn(ACK_VALUES)
  @IsOptional()
  ackOnly?: AckValue;

  @ApiPropertyOptional({ description: 'Resolution filter.', enum: RESOLVED_VALUES, example: 'unresolved' })
  @IsIn(RESOLVED_VALUES)
  @IsOptional()
  resolved?: ResolvedValue;

  @ApiPropertyOptional({ description: 'Max rows (1..200).', example: 50, type: Number })
  @Transform(toIntOrUndefined)
  @IsInt()
  @Min(1)
  @Max(200)
  @IsOptional()
  limit?: number;

  @ApiPropertyOptional({ description: 'Opaque pagination cursor (Phase 1: not implemented).', type: String })
  @IsOptional()
  cursor?: string;
}
