import { HttpException, HttpStatus } from '@nestjs/common';
import type { BudgetExceededErrorDTO } from '@kineticflux/shared-dto';

export class BudgetExceededException extends HttpException {
  constructor(body: BudgetExceededErrorDTO) {
    super(
      { statusCode: HttpStatus.UNPROCESSABLE_ENTITY, ...body },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
