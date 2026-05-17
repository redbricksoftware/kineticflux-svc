import { SetMetadata } from '@nestjs/common';

export interface AuditPlatformAccessOptions {
  action: string;                         // e.g. 'flow.viewed'
  targetResourceType?: string;            // e.g. 'flow'
  targetResourceIdParam?: string;         // path param name carrying the resource ID
}

export const AUDIT_PLATFORM_ACCESS_KEY = 'auditPlatformAccess';
export const AuditPlatformAccess = (opts: AuditPlatformAccessOptions) => SetMetadata(AUDIT_PLATFORM_ACCESS_KEY, opts);
