/**
 * Strip CR/LF from a single-line mail field (subject, recipient address)
 * before it is placed into an SES `SendEmailCommand` input. Defence-in-depth
 * against SMTP/SES header injection (ARJ-8; ported from token-svc's
 * `safeOrgName`): a subject built by interpolating org-controlled data (e.g.
 * an adversarial org name containing `\r\n`) could otherwise inject extra
 * header-like content. A legitimate subject or address never contains
 * CR/LF, so collapsing any that appears to a single space is lossless.
 *
 * Deliberately NOT applied to the message body: the Text/Html MIME part
 * legitimately spans multiple lines (see sesMailer.service.ts), and SES's
 * structured SendEmail API — unlike hand-built raw SMTP — never lets body
 * content leak into header-parsing space, so it isn't an injection vector.
 */
export function stripCrLf(text: string): string {
  return text.replace(/[\r\n]+/g, ' ');
}

/**
 * A name that somebody else chose, for the body of a mail: on one line and not longer
 * than a name needs, so that it cannot be read as a paragraph of ours (svc-992-03).
 */
export function nameInMail(name: string, max = 80): string {
  // Control and format characters (also those that turn the direction of the text around) and every kind of line break.
  const line = name.replace(/[\p{C}\s]+/gu, ' ').trim();
  const characters = [...line];
  return characters.length > max ? `${characters.slice(0, max - 1).join('')}…` : line;
}
