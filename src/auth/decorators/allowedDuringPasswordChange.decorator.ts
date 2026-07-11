import { SetMetadata } from '@nestjs/common';

export const ALLOWED_DURING_PASSWORD_CHANGE_KEY = 'allowed_during_password_change';

/**
 * Exempts a route from the global PasswordChangeRequiredGuard so a user whose
 * mustChangePassword flag is set can still reach it. Keep this list minimal:
 * the change-password endpoint itself plus the identity reads the web shell
 * needs to render the forced screen (/auth/profile, /auth/useraccess).
 */
export const AllowedDuringPasswordChange = () => SetMetadata(ALLOWED_DURING_PASSWORD_CHANGE_KEY, true);
