import type { Request } from 'express';

export interface PlatformRequest extends Request {
  user: { sub: string };
  platformRole: 'PLATFORM_ADMIN' | 'SUPER_ADMIN';
}
