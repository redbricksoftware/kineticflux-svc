import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsEmail, IsString, IsUUID, MaxLength, MinLength, ValidateNested } from 'class-validator';

export class NewOwnerDTO {
  @ApiProperty({ description: 'An organization that loses its last administrator or owner with this account.', type: String, format: 'uuid' })
  @IsUUID()
  organizationId!: string;

  @ApiProperty({ description: 'Email address of an existing, active account that is not platform staff. The person becomes OWNER.', example: 'jane@acme.com', type: String, format: 'email' })
  @IsEmail()
  @MaxLength(254)
  email!: string;
}

export class CloseAdministratorDTO {
  @ApiProperty({ description: 'Why the account is closed. Kept in the audit log; the members do not see it.', type: String, minLength: 10, maxLength: 1000 })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(10)
  @MaxLength(1000)
  reason!: string;

  @ApiProperty({ description: 'One for each organization that would be left without an administrator, or without an owner if it has one.', type: [NewOwnerDTO] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => NewOwnerDTO)
  newOwners!: NewOwnerDTO[];
}

export enum MachineAccessKindENUM {
  MCP_CLIENT = 'MCP_CLIENT',
  AGENT = 'AGENT',
}

/** Something that signs in with a secret of its own, which the closed person knows or could have made. */
export class MachineAccessDTO {
  @ApiProperty({ type: String, format: 'uuid' })
  organizationId!: string;

  @ApiProperty({ enum: MachineAccessKindENUM, enumName: 'MachineAccessKindENUM' })
  kind!: MachineAccessKindENUM;

  @ApiProperty({ description: 'The clientId or the agentId.', type: String })
  id!: string;

  @ApiProperty({ type: String })
  name!: string;
}

export class ClosedAdministratorDTO {
  @ApiProperty({ type: String, format: 'uuid' })
  userId!: string;

  @ApiProperty({ description: 'The people who were told by mail.', type: Number })
  told!: number;

  @ApiProperty({ description: 'The people whose mail could not be sent.', type: Number })
  notTold!: number;

  @ApiProperty({
    description: 'What goes on working without the account until somebody revokes it: the MCP clients that the person made, and the agent of each organization that they administered.',
    type: [MachineAccessDTO],
  })
  machineAccess!: MachineAccessDTO[];

  @ApiProperty({
    description: 'The organizations that the person administered beside somebody else. The membership there stays, so the person administers them again if the account is ever reopened: end it there if that must not be.',
    type: [String],
    format: 'uuid',
  })
  administersAgainIfReopened!: string[];
}
