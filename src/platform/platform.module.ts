import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PlatformAuditLog, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { PlatformAdminGuard } from './guards/platformAdmin.guard';
import { PlatformAuditLogService } from './services/platformAuditLog.service';

const ENTITIES = [PlatformAuditLog, RoleMembership];

@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
  providers: [PlatformAdminGuard, PlatformAuditLogService],
  exports: [PlatformAuditLogService],
})
export class PlatformModule {}
