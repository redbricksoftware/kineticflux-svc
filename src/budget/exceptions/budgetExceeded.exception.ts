import { HttpException, HttpStatus } from '@nestjs/common';
import type { BudgetExceededErrorDTO } from '@kineticflux/shared-dto';

export class BudgetExceededException extends HttpException {
  constructor(body: BudgetExceededErrorDTO) {
    super(
      { ...body, statusCode: HttpStatus.UNPROCESSABLE_ENTITY },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
