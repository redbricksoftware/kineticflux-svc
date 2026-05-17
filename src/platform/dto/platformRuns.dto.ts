import { ApiProperty } from '@nestjs/swagger';

export class PlatformFailedRunRowDTO {
  @ApiProperty() flowRunId: string;
  @ApiProperty() organizationId: string;
  @ApiProperty() organizationName: string;
  @ApiProperty({ nullable: true }) externalOrgId: string | null;
  @ApiProperty() flowId: string;
  @ApiProperty() flowName: string;
  @ApiProperty() status: 'FAILED';
  @ApiProperty() startedAt: string;
  @ApiProperty({ nullable: true }) finishedAt: string | null;
}

export class PlatformFailedRunsListDTO {
  @ApiProperty({ type: [PlatformFailedRunRowDTO] }) items: PlatformFailedRunRowDTO[];
  @ApiProperty({ type: String, nullable: true }) nextCursor: string | null;
}
