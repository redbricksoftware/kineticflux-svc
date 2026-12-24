import { ConflictException } from '@nestjs/common';

const REFUSALS = {
  /** The vendor account of the sign-in is not the one of the connection. */
  SIGN_IN_OTHER_ACCOUNT: ({ connection, account }: SignInAgainOf) =>
    `The connection "${connection}" belongs to the account "${account}", which this sign-in has no access to. Nothing was changed. Sign in with that account, or add a new connection for the other one.`,
  /** Its credentials were not made by a sign-in, or somebody changed them, so nobody can say whose they are. */
  SIGN_IN_ACCOUNT_UNKNOWN: () => 'It is not known which account this connection belongs to, so a sign-in cannot renew it. Nothing was changed. Enter its credentials again, or add a new connection.',
  SIGN_IN_CONNECTION_GONE: () => 'This connection was deleted in the meantime. Nothing was changed.',
};

export interface SignInAgainOf {
  /** What the user calls the connection. */
  connection?: string;
  /** Its account at the vendor, by a name if there is one. */
  account?: string;
}

/** A sign-in that was to renew one connection, and cannot (svc-1037-01). The popup hands `code` and the names to web, which has the texts. */
export class SignInAgainRefusedException extends ConflictException {
  constructor(
    readonly code: keyof typeof REFUSALS,
    readonly of: SignInAgainOf = {},
  ) {
    super({ statusCode: 409, error: 'Conflict', code, message: REFUSALS[code](of), ...of });
  }
}
