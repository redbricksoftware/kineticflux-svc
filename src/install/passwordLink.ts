import { RefreshTokenSession, User } from '@kineticflux/shared-dto';
import { applyPublicUrl } from '../shared/config/publicUrl.js';
import { AppDataSource } from '../data-source.js';
import { endPendingLinks } from '../auth/helpers/pendingPasswordLinks.js';
import { newPasswordLinkCode, passwordLinkUrl } from '../auth/utils/passwordLink.util.js';
import { complain, say } from './terminal.js';

/**
 * `node dist/install/passwordLink.js <email>`: a link to choose a new password, for an installation without email,
 * where "Forgot password" reaches nobody. Whoever can run this can read the database as well.
 */
const LINK_TTL_MS = 24 * 60 * 60 * 1000;

const email = process.argv[2]?.trim();
if (!email) {
  complain('Name the email address of the account.');
  process.exit(2);
}
applyPublicUrl(process.env);
const webBaseUrl = process.env.WEB_BASE_URL?.replace(/\/+$/, '');
try {
  if (!webBaseUrl) throw new Error('PUBLIC_URL (or WEB_BASE_URL) is not set, so there is no address for the link.');
  await AppDataSource.initialize();
  const code = await newPasswordLinkCode(LINK_TTL_MS);
  const userId = await AppDataSource.transaction(async (em) => {
    const user = await em.createQueryBuilder(User, 'u').setLock('for_no_key_update').where('LOWER(u.emailOrUserName) = LOWER(:email)', { email }).getOne();
    if (!user?.isAccountActive) throw new Error(`No open account has the address ${email}.`);
    await em.update(User, { userId: user.userId }, code.stored);
    await endPendingLinks(em, user.userId);
    // Whoever asks for this has lost the password, perhaps to somebody else.
    await em.delete(RefreshTokenSession, { user: { userId: user.userId } });
    return user.userId;
  });
  say(`Choose a new password here. The link works once, and for one day:\n${passwordLinkUrl(webBaseUrl, userId, code)}`);
} catch (err) {
  complain((err as Error).message);
  process.exitCode = 1;
} finally {
  if (AppDataSource.isInitialized) await AppDataSource.destroy();
}
