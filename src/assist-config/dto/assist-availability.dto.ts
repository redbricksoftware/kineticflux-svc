import { ApiProperty } from '@nestjs/swagger';

export const ASSIST_UNAVAILABLE_REASONS = ['disabled', 'platform_not_configured', 'org_not_configured'] as const;
export type AssistUnavailableReason = (typeof ASSIST_UNAVAILABLE_REASONS)[number];

export class AssistAvailabilityDTO {
  @ApiProperty({ type: Boolean })
  available!: boolean;

  @ApiProperty({ enum: ASSIST_UNAVAILABLE_REASONS, nullable: true, description: 'Null when available.' })
  reason!: AssistUnavailableReason | null;
}

export class AssistAvailabilityViewDTO {
  @ApiProperty({ type: AssistAvailabilityDTO, description: 'For the conversations of the caller, whose personal key counts.' })
  mine!: AssistAvailabilityDTO;

  @ApiProperty({ type: AssistAvailabilityDTO, description: 'For what runs on the key of the organization or the platform only: help with one step, and automatic diagnosis.' })
  org!: AssistAvailabilityDTO;
}
