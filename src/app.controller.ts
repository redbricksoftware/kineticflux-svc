import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppService } from './app.service.js';
import { Public } from './auth/decorators/public.decorator.js';

@ApiTags('Health')
@Controller()
// Unauthenticated liveness probes — exempt from the global auth pipeline.
@Public()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  @ApiOperation({
    summary: 'Health probe',
    description: 'Public — no auth. Returns a static greeting string. Used as a basic liveness check.',
  })
  @ApiOkResponse({ description: 'Service is reachable.', type: String })
  getHello(): string {
    return this.appService.getHello();
  }

  @Get('health')
  @ApiOperation({
    summary: 'Health probe (conventional path)',
    description: 'Public — no auth. Returns {"status":"ok"} when the process is reachable. Intended for orchestrator liveness checks; pairs with the root `GET /` probe.',
  })
  @ApiOkResponse({ description: 'Service is reachable.', schema: { example: { status: 'ok' } } })
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
