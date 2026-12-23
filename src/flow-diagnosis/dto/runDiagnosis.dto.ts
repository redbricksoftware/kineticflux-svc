import { ApiProperty } from '@nestjs/swagger';
import { RunDiagnosisResponseDTO } from '@kineticflux/shared-dto';

export class RunDiagnosisDTO extends RunDiagnosisResponseDTO {
  @ApiProperty({ description: 'Whether the diagnosis is about the error of the requested run: its own, or that of another run which failed in the same way.', type: Boolean })
  isSameError!: boolean;
}
