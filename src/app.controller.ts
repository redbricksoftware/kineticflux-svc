import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppService } from './app.service';

@ApiTags('Health')
@Controller()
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
}
