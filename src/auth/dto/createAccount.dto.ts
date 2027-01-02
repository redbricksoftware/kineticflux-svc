import { ApiHideProperty, ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { AdminUserDetailDTO, CreateUserDTO, UserSummaryDTO } from '@kineticflux/shared-dto';
import { IsEmpty } from 'class-validator';

/** Body of POST /admin/users. The person chooses the password, through an emailed link (ruling D35). */
export class CreateAccountDTO extends PickType(CreateUserDTO, ['emailOrUserName', 'name'] as const) {
  /** Only here so that callers from before D35 are told what changed. */
  @ApiHideProperty()
  @IsEmpty({ message: 'temporaryPassword is no longer accepted: the person gets an email with a link to set their own password. Leave the field out.' })
  temporaryPassword?: never;
}

/** Response of GET /admin/users/:userId. */
export class AccountDetailDTO extends AdminUserDetailDTO {
  @ApiProperty({ description: 'Whether the person has set a password of their own. Until then POST /admin/users/:userId/set-password-link works. False for a temporary password that staff chose.', example: true, type: Boolean })
  hasOwnPassword!: boolean;
}

export class SetPasswordLinkResultDTO {
  @ApiProperty({ description: 'Whether the email with the link was handed to the mail service. When false, send it again with POST /admin/users/:userId/set-password-link.', example: true, type: Boolean })
  setPasswordLinkSent!: boolean;

  @ApiProperty({ description: 'Whether this server can send email at all. False with MAILER_PROVIDER=log: then no link reaches anybody until it is set to smtp or ses.', example: true, type: Boolean })
  mailSetUp!: boolean;

  @ApiPropertyOptional({ description: 'The link itself, only with MAILER_PROVIDER=none: pass it on to the person. It works once.', type: String })
  setPasswordLink?: string;
}

export class CreatedAccountDTO extends UserSummaryDTO implements SetPasswordLinkResultDTO {
  @ApiProperty({ description: 'Whether the email with the link was handed to the mail service. When false, send it again with POST /admin/users/:userId/set-password-link.', example: true, type: Boolean })
  setPasswordLinkSent!: boolean;

  @ApiProperty({ description: 'Whether this server can send email at all. False with MAILER_PROVIDER=log: then no link reaches anybody until it is set to smtp or ses.', example: true, type: Boolean })
  mailSetUp!: boolean;

  @ApiPropertyOptional({ description: 'The link itself, only with MAILER_PROVIDER=none: pass it on to the person. It works once.', type: String })
  setPasswordLink?: string;
}
