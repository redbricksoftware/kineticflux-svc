import { Module } from '@nestjs/common';
import { MicrosoftOauthController } from './microsoft-oauth.controller.js';

/**
 * Microsoft 365 OAuth ingress module.
 *
 * Auth (ConnectorInstance create/update) is handled by the generic
 * ConnectorsModule. This module owns only the OAuth callback + start routes.
 * MicrosoftOauthService is provided + exported by ConnectorsModule and injected
 * here via the module reference passed at wiring time.
 */
@Module({
  controllers: [MicrosoftOauthController],
})
export class M365Module {}
