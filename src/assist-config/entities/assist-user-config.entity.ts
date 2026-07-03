import { Column, CreateDateColumn, Entity, Unique, UpdateDateColumn } from 'typeorm';
import { AssistProviderENUM, PrimaryUuidV7Column } from '@kineticflux/shared-dto';

/** Per-(org,user) personal Assist config (BYO-key). The key itself lives in Vault via `apiKeySecretRefId`. */
@Entity('assist_user_configs')
@Unique('uq_assist_user_config_org_user', ['organizationId', 'userId'])
export class AssistUserConfig {
  @PrimaryUuidV7Column() id!: string;

  @Column({ type: 'uuid' }) organizationId!: string;
  @Column({ type: 'uuid' }) userId!: string;

  // DTO-ARCH-007: shared Postgres enum type with assist_org_configs.provider /
  // assist_platform_configs.provider (same TS enum) — see the comment on
  // AssistOrgConfig.provider in shared-dto. Without this, TypeORM mints a
  // third per-table type; migration: 1780235892000-ConsolidateAssistProviderEnum.
  @Column({ type: 'enum', enum: AssistProviderENUM, enumName: 'assist_provider_enum' }) provider!: AssistProviderENUM;

  @Column({ type: 'text' }) modelId!: string;
  /** Org-scoped SecretRef pointing at the user's key in Vault; null for Ollama (keyless). */
  @Column({ type: 'uuid', nullable: true }) apiKeySecretRefId!: string | null;
  @Column({ type: 'text', nullable: true }) baseUrl!: string | null;

  @CreateDateColumn({ type: 'timestamp with time zone' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamp with time zone' }) updatedAt!: Date;
}
