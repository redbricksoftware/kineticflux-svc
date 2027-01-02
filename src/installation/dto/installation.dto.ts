import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** What every visitor may know, so that web offers only what is there. */
export class InstallationDTO {
  @ApiProperty({ description: 'True until somebody has made the first account with the code from the log of svc.', type: Boolean })
  firstAccountNeeded!: boolean;

  @ApiProperty({ description: 'Whether token-svc is part of this installation: credits, billing and prices.', type: Boolean })
  billing!: boolean;

  @ApiProperty({ description: 'Whether eval-svc is part of this installation.', type: Boolean })
  evals!: boolean;

  @ApiProperty({ description: 'Whether people can ask for paid help with building a flow.', type: Boolean })
  quotes!: boolean;

  @ApiProperty({ description: 'Whether this installation sends email.', type: Boolean })
  mail!: boolean;
}

export class CreateFirstAccountDTO {
  @ApiProperty({ description: 'The one-time code that svc writes to its log until the first account exists.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  code!: string;

  @ApiProperty({ example: 'jordan@acme.com' })
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @ApiProperty({ example: 'Jordan Lee' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  password!: string;

  @ApiProperty({ example: 'Acme Inc.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  organizationName!: string;
}
