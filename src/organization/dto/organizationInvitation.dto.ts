import { ApiProperty } from '@nestjs/swagger';
import { RoleENUM } from '@kineticflux/shared-dto';
import { IsEmail, IsIn, IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';
import { ORGANIZATION_INVITE_ROLES } from '../helpers/roleGrantPolicy.js';

export class CreateOrganizationInvitationDTO {
  @ApiProperty({ example: 'teammate@example.com', description: 'Email address of the person to invite.' })
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @ApiProperty({ enum: ORGANIZATION_INVITE_ROLES, example: RoleENUM.MEMBER, description: 'Organization-scoped role to offer.' })
  @IsIn(ORGANIZATION_INVITE_ROLES)
  roleENUM!: RoleENUM;
}

export class PreviewInvitationDTO {
  @ApiProperty({ description: 'Invitation token from the email link fragment.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token!: string;
}

export class AcceptInvitationDTO {
  @ApiProperty({ description: 'Invitation token from the email link fragment.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token!: string;
}

export class AcceptNewInvitationDTO {
  @ApiProperty({ description: 'Invitation token from the email link fragment.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token!: string;

  @ApiProperty({ example: 'Jordan Lee', description: 'Display name for the new account.' })
  @IsString()
  @IsNotEmpty()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @ApiProperty({ description: 'Password chosen by the invited person.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  password!: string;
}
