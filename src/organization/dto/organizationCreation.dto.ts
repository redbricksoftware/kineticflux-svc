import { ApiProperty } from '@nestjs/swagger';

export class OrganizationCreationDTO {
  @ApiProperty({ description: 'Whether this installation may have more than one organization (ALLOW_MULTIPLE_ORGANIZATIONS).', type: Boolean })
  multipleAllowed!: boolean;

  @ApiProperty({ description: 'Whether an organization can be created now. False when one exists and only one is allowed: creating is then refused with 409 SINGLE_ORGANIZATION_ONLY.', type: Boolean })
  available!: boolean;
}
