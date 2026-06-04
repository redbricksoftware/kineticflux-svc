import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class FlowFilterOptionDTO {
  @ApiProperty({ description: 'Flow id', type: String, format: 'uuid' })
  flowId!: string;

  @ApiProperty({ description: 'Flow name at time of query', type: String })
  name!: string;

  @ApiPropertyOptional({ description: 'Soft-delete timestamp; null if active', type: String, format: 'date-time', nullable: true })
  deletedAt!: Date | null;
}
