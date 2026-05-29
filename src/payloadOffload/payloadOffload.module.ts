import { Global, Module } from '@nestjs/common';
import { PayloadOffloadService } from './services/payloadOffload.service.js';

@Global()
@Module({
  providers: [PayloadOffloadService],
  exports: [PayloadOffloadService],
})
export class PayloadOffloadModule {}
