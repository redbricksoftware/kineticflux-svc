import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

/** Platform-admin-only update of an org's run-execution settings.
 *  Currently just the scheduled-run interval floor. */
export class UpdateOrgRunSettingsDTO {
  /** Minimum allowed seconds between scheduled runs for this org.
   *  Structural bounds 1..86400s (24h); the effective lower limit is the
   *  platform hard floor SCHEDULE_HARD_MIN_SECONDS (default 30s), enforced in
   *  the controller. Default org value is 900 (15 min). Only platform admins
   *  may set this. */
  @ApiPropertyOptional({
    description: 'Minimum allowed seconds between scheduled runs for this org. 1–86400 (24h); values below the platform hard floor (SCHEDULE_HARD_MIN_SECONDS env, default 30s) are rejected. Default 900 (15 min).',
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
