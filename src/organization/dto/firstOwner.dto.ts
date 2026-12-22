import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { CreateOrganizationDTO } from '@kineticflux/shared-dto';
import { IsEmail, IsOptional, MaxLength } from 'class-validator';

export class NameFirstOwnerDTO {
  @ApiProperty({ description: 'Email address of an existing, active account. The person becomes OWNER.', example: 'jane@acme.com', type: String, format: 'email' })
  @IsEmail()
  @MaxLength(254)
  email!: string;
}

export class CreateOrganizationWithOwnerDTO extends CreateOrganizationDTO {
  @ApiPropertyOptional({
    description: 'Email address of the first owner: an existing, active account that is not platform staff. When it cannot be used, the organization is not created.',
    example: 'jane@acme.com',
    type: String,
    format: 'email',
  })
  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  firstOwnerEmail?: string;
}
