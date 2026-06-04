import { ApiProperty } from '@nestjs/swagger';

export class PlatformDriftRowDTO {
  @ApiProperty() organizationId!: string;
  @ApiProperty() organizationName!: string;
  @ApiProperty({ nullable: true }) externalOrgId!: string | null;
  @ApiProperty() flowId!: string;
  @ApiProperty() flowName!: string;
  @ApiProperty() vertexId!: string;
  @ApiProperty() componentName!: string;
  @ApiProperty() currentVersion!: number;
  @ApiProperty() latestVersion!: number;
  @ApiProperty() versionsBehind!: number;
}

export class PlatformDriftListDTO {
  @ApiProperty({ type: [PlatformDriftRowDTO] }) items!: PlatformDriftRowDTO[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
