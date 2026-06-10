import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

/** Platform-admin-only update of an org's run-execution settings.
 *  Currently just the scheduled-run interval floor. */
export class UpdateOrgRunSettingsDTO {
  /** Minimum allowed seconds between scheduled runs for this org.
   *  1s..86400s (24h). Default org value is 900 (15 min). Only platform
   *  admins may set this — it can lower an org below the 900s default. */
  @ApiPropertyOptional({
    description: 'Minimum allowed seconds between scheduled runs for this org. 1–86400 (24h). Default 900 (15 min).',
    minimum: 1,
    maximum: 86400,
    example: 300,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(86400)
  runsMinScheduleIntervalSeconds?: number;
}
