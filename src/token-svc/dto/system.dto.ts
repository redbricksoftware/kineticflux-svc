import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AdminApiKeyRowDTO {
  @ApiProperty({ description: 'Key id.', type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ description: 'Display name.', example: 'platform-admin', type: String })
  name!: string;

  @ApiProperty({ description: 'First 12 chars of the plaintext key.', example: 'admin_AB', type: String })
  keyPrefix!: string;

  @ApiPropertyOptional({ description: 'Last time the key authenticated a request.', type: String, format: 'date-time', nullable: true })
  lastUsedAt!: string | null;

  @ApiPropertyOptional({ description: 'Revocation timestamp; null if active.', type: String, format: 'date-time', nullable: true })
  revokedAt!: string | null;

  @ApiProperty({ description: 'Created-at ISO datetime.', type: String, format: 'date-time' })
  createdAt!: string;
}

export class SystemEnvDTO {
  @ApiProperty({ description: 'Configured token-svc base URL (no admin key returned).', example: 'http://token-svc:3001', type: String })
  baseUrl!: string;

  @ApiProperty({ description: 'Configured outbound timeout in milliseconds.', example: 10000, type: Number })
  timeoutMs!: number;

  @ApiProperty({ description: 'When true, per-org keys are looked up server-side (v1: false).', example: false, type: Boolean })
  perOrgKeysEnabled!: boolean;
}
