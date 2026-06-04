import { ApiProperty } from '@nestjs/swagger';

export class PlatformDashboardKpisDTO {
  @ApiProperty() runsTotal!: number;
  @ApiProperty() runsFailed!: number;
  @ApiProperty() activeOrgs!: number;
  @ApiProperty() totalOrgs!: number;
  @ApiProperty({ description: 'p95 run latency in milliseconds.' }) runP95Ms!: number;
}

export class PlatformDashboardTopOrgRowDTO {
  @ApiProperty() organizationId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ nullable: true }) externalOrgId!: string | null;
  @ApiProperty() runsTotal!: number;
  @ApiProperty() runsFailed!: number;
  @ApiProperty() runP95Ms!: number;
}

export class PlatformDashboardThroughputBucketDTO {
  @ApiProperty() at!: string;
  @ApiProperty() success!: number;
  @ApiProperty() failure!: number;
}

export class PlatformDashboardDTO {
  @ApiProperty() kpis!: PlatformDashboardKpisDTO;
  @ApiProperty({ type: [PlatformDashboardThroughputBucketDTO] }) runsOverTime!: PlatformDashboardThroughputBucketDTO[];
  @ApiProperty({ type: [PlatformDashboardTopOrgRowDTO] }) topOrgs!: PlatformDashboardTopOrgRowDTO[];
}
