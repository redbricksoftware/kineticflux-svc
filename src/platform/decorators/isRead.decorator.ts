import { SetMetadata } from '@nestjs/common';

export const IS_READ_KEY = 'kf:is_read';

/**
 * For a POST that changes nothing and has a body only because its question is too long for a URL: somebody
 * who impersonates needs no reason for it (web-001-02). Not for a route that starts, sends or spends something.
 */
export const IsRead = () => SetMetadata(IS_READ_KEY, true);
