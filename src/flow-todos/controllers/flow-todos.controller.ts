import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CreateFlowTodoItemDTO, FlowTodoItemRead, PermissionENUM, UpdateFlowTodoItemDTO } from '@kineticflux/shared-dto';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { FlowTodosService } from '../services/flow-todos.service.js';

@ApiTags('Flow Todos & Ideas')
@ApiBearerAuth()
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@Controller('organizations/:orgId/flows/:flowId/todos')
export class FlowTodosController {
  constructor(private readonly svc: FlowTodosService) {}

  @ApiOperation({ summary: 'List todos & ideas for a flow' })
  @ApiResponse({ status: 200, description: 'Open items first (sortOrder), completed last.' })
  @ApiResponse({ status: 404, description: 'Flow not found in this org.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Get()
  async list(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string): Promise<FlowTodoItemRead[]> {
    return this.svc.list({ organizationId: orgId, flowId });
  }

  @ApiOperation({ summary: 'Add a todo or idea to a flow' })
  @ApiResponse({ status: 201, description: 'Item created at the end of the open list.' })
  @ApiResponse({ status: 404, description: 'Flow not found in this org.' })
  @ApiResponse({ status: 422, description: 'Per-flow item limit (200) reached.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @HttpCode(HttpStatus.CREATED)
  @Post()
  async create(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: CreateFlowTodoItemDTO, @CurrentUser() user: RequestUser): Promise<FlowTodoItemRead> {
    return this.svc.create({ organizationId: orgId, flowId, actorUserId: user.sub, body });
  }

  @ApiOperation({ summary: 'Update a todo/idea (text, kind, sortOrder, completed)' })
  @ApiResponse({ status: 200, description: 'Item updated.' })
  @ApiResponse({ status: 404, description: 'Item not found in this org+flow.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @Patch(':flowTodoItemId')
  async update(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('flowTodoItemId', ParseUUIDPipe) flowTodoItemId: string,
    @Body() body: UpdateFlowTodoItemDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<FlowTodoItemRead> {
    return this.svc.update({ organizationId: orgId, flowId, flowTodoItemId, actorUserId: user.sub, body });
  }

  @ApiOperation({ summary: 'Delete a todo/idea' })
  @ApiResponse({ status: 204, description: 'Item deleted.' })
  @ApiResponse({ status: 404, description: 'Item not found in this org+flow.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':flowTodoItemId')
  async remove(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Param('flowTodoItemId', ParseUUIDPipe) flowTodoItemId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.svc.remove({ organizationId: orgId, flowId, flowTodoItemId, actorUserId: user.sub });
  }
}
