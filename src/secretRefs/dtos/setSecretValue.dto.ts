import { CreateSecretRefDTO } from '@kineticflux/shared-dto';
import { PickType } from '@nestjs/swagger';

/** A new value for an existing secret: the same rules as for the first one. */
export class SetSecretValueDTO extends PickType(CreateSecretRefDTO, ['value'] as const) {}
