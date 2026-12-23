import { ApiProperty } from '@nestjs/swagger';
import { BlankedFieldDTO, TemplateDetailDTO, TemplateRowDTO } from '@kineticflux/shared-dto';

const BLANKED = {
  description: 'The fields that were left out of the template: those the request named, credentials, and every value that is hidden from the caller, who may not edit the flow.',
  type: () => BlankedFieldDTO,
  isArray: true,
};

export class SavedTemplateDetailDTO extends TemplateDetailDTO {
  @ApiProperty(BLANKED)
  blankedFields!: BlankedFieldDTO[];
}

export class SavedTemplateRowDTO extends TemplateRowDTO {
  @ApiProperty(BLANKED)
  blankedFields!: BlankedFieldDTO[];
}
