import { BadRequestException, Body, Controller, Delete, Get, Header, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBody, ApiBearerAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { CreateTriggerDTO, PermissionENUM, Trigger, TriggerWithSecretDTO, UpdateTriggerDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { SetTriggerSigningSecretDTO } from '../dto/setTriggerSigningSecret.dto.js';
import { ListWebhookDeliveriesQueryDTO, WebhookDeliveryListDTO } from '../dto/webhookDeliveryList.dto.js';
import { WebhookHandshakesDTO } from '../dto/webhookHandshake.dto.js';
import { awaitsVendorSecret, takesHandshake } from '../services/connectorWebhookTriggers.js';
import { TriggerCrudService } from '../services/triggerCrud.service.js';
import { WebhookDeliveryListService } from '../services/webhookDeliveryList.service.js';
import { WebhookHandshakeService } from '../services/webhookHandshake.service.js';

/**
 * Authenticated admin endpoints for managing Trigger rows. Org-scoped.
 *
 * The webhook-ingress endpoint (`POST /webhooks/:flowId/:triggerId`) lives
 * on a SEPARATE controller (WebhooksController) because it must remain
 * unauthenticated at the framework layer.
 */
@ApiTags('Triggers')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this org.' })
@Controller('organizations/:orgId/flows/:flowId/triggers')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class TriggersAdminController {
  constructor(
    private readonly crud: TriggerCrudService,
    private readonly handshakes: WebhookHandshakeService,
    private readonly deliveries: WebhookDeliveryListService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Create a Trigger',
    description: 'Creates a Trigger row for the given flow vertex. For WEBHOOK kind, generates a 32-byte signing secret server-side, persists it to a SecretRef, and returns the plaintext **once** in the response. Requires FLOW_EDIT on the org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiBody({ type: CreateTriggerDTO })
  @ApiCreatedResponse({ type: TriggerWithSecretDTO, description: 'Trigger created. `signingSecret` is plaintext and is returned ONCE.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this org, or vertex id missing.' })
  async create(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: CreateTriggerDTO, @CurrentUser() user: RequestUser): Promise<TriggerWithSecretDTO> {
    return this.crud.create(organizationId, flowId, body, user.sub);
  }

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'List Triggers for a flow',
    description: 'Returns all Trigger rows attached to the given flow. Requires FLOW_READ on the org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiOkResponse({ type: [Trigger], description: 'Array of Trigger rows. `signingSecret` is never returned on read.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this org.' })
  async list(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string): Promise<Trigger[]> {
    return this.crud.list(organizationId, flowId);
  }

  @Get(':triggerId')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Get a Trigger by id',
    description: 'Returns a single Trigger row. Requires FLOW_READ on the org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiParam({ name: 'triggerId', type: String, format: 'uuid', description: 'Trigger id.' })
  @ApiOkResponse({ type: Trigger, description: 'Trigger row.' })
  @ApiNotFoundResponse({ description: 'Trigger not found in this flow/org.' })
  async findOne(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Param('triggerId', ParseUUIDPipe) triggerId: string): Promise<Trigger> {
    return this.crud.findOne(organizationId, flowId, triggerId);
  }

  @Patch(':triggerId')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Update a Trigger',
    description:
      'Patches name/enabled/config and optionally rotates the signing secret. When `rotateSecret` is true, a new SecretRef is written and the new plaintext is returned in the response (the only time after create that this happens). Requires FLOW_EDIT on the org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiParam({ name: 'triggerId', type: String, format: 'uuid', description: 'Trigger id.' })
  @ApiBody({ type: UpdateTriggerDTO })
  @ApiOkResponse({ type: TriggerWithSecretDTO, description: 'Updated Trigger; `signingSecret` is non-null only when `rotateSecret: true` was passed.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiNotFoundResponse({ description: 'Trigger not found in this flow/org.' })
  async update(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('triggerId', ParseUUIDPipe) triggerId: string,
    @Body() body: UpdateTriggerDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<TriggerWithSecretDTO> {
    return this.crud.update(organizationId, flowId, triggerId, body, user.sub);
  }

  @Patch('by-vertex/:vertexId/rotate')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: "Rotate a webhook trigger's signing or polling secret by canvas vertexId",
    description:
      'Convenience wrapper for the canvas Rotate button. Looks up the Trigger by (orgId, flowId, vertexId) and rotates the requested credential. Returns the new plaintext exactly once. Old secret stops working immediately. Requires FLOW_EDIT on the org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiParam({ name: 'vertexId', type: String, description: 'Canvas node id matching Trigger.vertexId.' })
  @ApiBody({
    description: 'Optional. Which credential to rotate. Default `signing` preserves the existing canvas rotate-button behavior.',
    required: false,
    schema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['signing', 'polling', 'all'], default: 'signing' },
      },
    },
  })
  @ApiOkResponse({ type: TriggerWithSecretDTO, description: 'Rotated Trigger; signingSecret and/or pollingSecret are the new plaintexts.' })
  @ApiNotFoundResponse({ description: 'No Trigger exists for this (org, flow, vertex).' })
  async rotateByVertex(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('vertexId') vertexId: string,
    @Body() body: { target?: 'signing' | 'polling' | 'all' } | undefined,
    @CurrentUser() user: RequestUser,
  ): Promise<TriggerWithSecretDTO> {
    const target = body?.target ?? 'signing';
    if (target !== 'signing' && target !== 'polling' && target !== 'all') {
      throw new BadRequestException({ error: 'invalid_target' });
    }
    const trigger = await this.crud.findByVertex(organizationId, flowId, vertexId);
    return this.crud.update(
      organizationId,
      flowId,
      trigger.triggerId,
      {
        rotateSecret: target === 'signing' || target === 'all',
        rotatePollingSecret: target === 'polling' || target === 'all',
      },
      user.sub,
    );
  }

  @Put(':triggerId/signing-secret')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Supply a vendor-minted signing secret',
    description:
      'Stores an operator-pasted signing secret for a connector trigger whose vendor MINTS THE SECRET ITSELF (Stripe, Shopify, Zoom, Airtable, Notion, monday) and therefore cannot accept ours. ' +
      'This is additive: it does not change the server-minted, reveal-once contract that every generic webhook trigger keeps. ' +
      'REJECTED with 400 for a platform-minted trigger — use the rotate endpoint there instead, so nobody can substitute a weak hand-picked secret for 32 bytes of CSPRNG output. ' +
      'The value is write-only: it is stored in Vault via the same SecretRef path as a minted secret, never logged, and never returned by any endpoint (this route answers 204). ' +
      'Requires FLOW_EDIT on the org — the same permission that already governs trigger create / patch / rotate / delete.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiParam({ name: 'triggerId', type: String, format: 'uuid', description: 'Trigger id.' })
  @ApiBody({ type: SetTriggerSigningSecretDTO })
  @ApiNoContentResponse({ description: 'Secret stored. Nothing is returned — the value is never echoed.' })
  @ApiBadRequestResponse({ description: 'Validation failure, or the trigger is platform-minted / NONE-strategy / a SCHEDULE row.' })
  @ApiNotFoundResponse({ description: 'Trigger not found in this flow/org.' })
  async setSigningSecret(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('triggerId', ParseUUIDPipe) triggerId: string,
    @Body() body: SetTriggerSigningSecretDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<void> {
    await this.crud.setSigningSecret(organizationId, flowId, triggerId, body.signingSecret, user.sub);
    await this.handshakes.forget(triggerId);
  }

  @Get(':triggerId/handshakes')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'The tokens that a vendor sent to verify the address of a trigger',
    description:
      'Notion sends its `verification_token` once, unsigned, and shows it nowhere. While the trigger is published, enabled and without a secret that has verified a request, the token is kept for one hour. ' +
      'ANYBODY who knows the address can send such a token, so none is used by itself: the person pastes it in Notion first, which accepts only its own, and then supplies the same value through `PUT …/signing-secret`. ' +
      'That deletes the tokens. Until a request was verified with that value, new tokens are still taken: it can have been a wrong one. After that none is: a new subscription in Notion needs a new trigger step. Requires FLOW_EDIT on the org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiParam({ name: 'triggerId', type: String, format: 'uuid', description: 'Trigger id.' })
  @ApiOkResponse({ type: WebhookHandshakesDTO })
  @ApiNotFoundResponse({ description: 'Trigger not found in this flow/org.' })
  async listHandshakes(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Param('triggerId', ParseUUIDPipe) triggerId: string): Promise<WebhookHandshakesDTO> {
    const trigger = await this.crud.findOne(organizationId, flowId, triggerId);
    const takesTokens = takesHandshake(trigger);
    return { awaitsSecret: awaitsVendorSecret(trigger.config), takesTokens, handshakes: takesTokens ? await this.handshakes.list(trigger.triggerId) : [] };
  }

  @Get(':triggerId/deliveries')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'What became of the events that were sent to a trigger',
    description:
      'Newest first, in pages, as far back as they are kept. A repeat of an event that already has its run is not listed. At most 60 ignored events (EVENT_NOT_SELECTED) a minute are. ' +
      'Never the body, the headers or the address of the sender. Requires FLOW_READ on the org, as the run history does.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiParam({ name: 'triggerId', type: String, format: 'uuid', description: 'Trigger id.' })
  @ApiOkResponse({ type: WebhookDeliveryListDTO })
  @ApiNotFoundResponse({ description: 'Trigger not found in this flow/org.' })
  async listDeliveries(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('triggerId', ParseUUIDPipe) triggerId: string,
    @Query() query: ListWebhookDeliveriesQueryDTO,
  ): Promise<WebhookDeliveryListDTO> {
    const trigger = await this.crud.findOne(organizationId, flowId, triggerId);
    return this.deliveries.list(organizationId, trigger.triggerId, query);
  }

  @Delete(':triggerId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Soft-delete a Trigger',
    description: 'Marks the Trigger row deleted. Webhook ingress for this trigger will respond 404 thereafter. Requires FLOW_EDIT on the org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiParam({ name: 'triggerId', type: String, format: 'uuid', description: 'Trigger id.' })
  @ApiNoContentResponse({ description: 'Trigger soft-deleted.' })
  @ApiNotFoundResponse({ description: 'Trigger not found in this flow/org.' })
  async softDelete(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Param('triggerId', ParseUUIDPipe) triggerId: string, @CurrentUser() user: RequestUser): Promise<void> {
    return this.crud.softDelete(organizationId, flowId, triggerId, user.sub);
  }
}
