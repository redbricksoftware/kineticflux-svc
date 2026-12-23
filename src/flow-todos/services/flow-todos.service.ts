import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreateFlowTodoItemDTO, Flow, FlowTodoItem, FlowTodoItemRead, UpdateFlowTodoItemDTO } from '@kineticflux/shared-dto';
import { namesOfMembers } from '../../shared/db/namesOfMembers.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { sortFlowTodoItems } from './sort-flow-todo-items.js';

export const MAX_ITEMS_PER_FLOW = 200;
export const SORT_GAP = 1000;

interface ScopeArgs {
  organizationId: string;
  flowId: string;
}

/**
 * Read-before-write exception: `create`'s cap-check `count`, `findScopedItem`'s
 * `findOne`, and `maxOpenSortOrder`'s query all deliberately query via the
 * WRITE connection instead of `readRepo`. Replica lag could under-count the
 * 200-item cap or 404 an item the caller just created/updated earlier in the
 * same request sequence. This is a deliberate exception to the "read replica
 * for queries" rule, not an oversight — do not switch these to `readRepo`.
 */
@Injectable()
export class FlowTodosService {
  constructor(
    @InjectRepository(FlowTodoItem) private readonly writeRepo: Repository<FlowTodoItem>,
    @InjectRepository(FlowTodoItem, 'read') private readonly readRepo: Repository<FlowTodoItem>,
    @InjectRepository(Flow, 'read') private readonly flowReadRepo: Repository<Flow>,
    private readonly events: KFEventEmitterV2,
  ) {}

  async list(args: ScopeArgs): Promise<FlowTodoItemRead[]> {
    await this.assertFlowInOrg(args);
    const items = await this.readRepo.find({
      where: { organizationId: args.organizationId, flowId: args.flowId },
    });
    const nameOf = await this.namesOn(args.organizationId, items);
    return sortFlowTodoItems(items).map((i) => this.toRead(i, nameOf));
  }

  async create(args: ScopeArgs & { actorUserId: string; body: CreateFlowTodoItemDTO }): Promise<FlowTodoItemRead> {
    await this.assertFlowInOrg(args);
    // Read-before-write exception — see class doc comment.
    const count = await this.writeRepo.count({
      where: { organizationId: args.organizationId, flowId: args.flowId },
    });
    if (count >= MAX_ITEMS_PER_FLOW) throw new UnprocessableEntityException('flow_todo_limit_reached');

    const sortOrder = (await this.maxOpenSortOrder(args)) + SORT_GAP;
    const saved = await this.writeRepo.save(
      this.writeRepo.create({
        organizationId: args.organizationId,
        flowId: args.flowId,
        text: args.body.text.trim(),
        kind: args.body.kind,
        sortOrder,
        completedAt: null,
        completedByUserId: null,
        createdByUserId: args.actorUserId,
      }),
    );
    this.events.emit('flow_todo_item.created', this.eventPayload(saved, args.actorUserId));
    return this.toRead(saved, await this.namesOn(args.organizationId, [saved]));
  }

  async update(args: ScopeArgs & { flowTodoItemId: string; actorUserId: string; body: UpdateFlowTodoItemDTO }): Promise<FlowTodoItemRead> {
    const item = await this.findScopedItem(args);
    const b = args.body;

    let fieldsChanged = false;
    if (b.text !== undefined) {
      item.text = b.text.trim();
      fieldsChanged = true;
    }
    if (b.kind !== undefined) {
      item.kind = b.kind;
      fieldsChanged = true;
    }
    if (b.sortOrder !== undefined) {
      item.sortOrder = b.sortOrder;
      fieldsChanged = true;
    }

    let completionEvent: 'flow_todo_item.completed' | 'flow_todo_item.uncompleted' | null = null;
    if (b.completed === true && item.completedAt === null) {
      item.completedAt = new Date();
      item.completedByUserId = args.actorUserId;
      completionEvent = 'flow_todo_item.completed';
    } else if (b.completed === false && item.completedAt !== null) {
      item.completedAt = null;
      item.completedByUserId = null;
      // Reopened items rejoin the END of the open list, not their old slot.
      item.sortOrder = (await this.maxOpenSortOrder(args)) + SORT_GAP;
      completionEvent = 'flow_todo_item.uncompleted';
    }

    const saved = await this.writeRepo.save(item);
    if (completionEvent) this.events.emit(completionEvent, this.eventPayload(saved, args.actorUserId));
    if (fieldsChanged) this.events.emit('flow_todo_item.updated', this.eventPayload(saved, args.actorUserId));
    return this.toRead(saved, await this.namesOn(args.organizationId, [saved]));
  }

  async remove(args: ScopeArgs & { flowTodoItemId: string; actorUserId: string }): Promise<void> {
    const item = await this.findScopedItem(args);
    await this.writeRepo.delete({
      flowTodoItemId: item.flowTodoItemId,
      organizationId: args.organizationId,
      flowId: args.flowId,
    });
    this.events.emit('flow_todo_item.deleted', this.eventPayload(item, args.actorUserId));
  }

  private async findScopedItem(args: ScopeArgs & { flowTodoItemId: string }): Promise<FlowTodoItem> {
    // Read-before-write exception — see class doc comment.
    const item = await this.writeRepo.findOne({
      where: { flowTodoItemId: args.flowTodoItemId, organizationId: args.organizationId, flowId: args.flowId },
    });
    if (!item) throw new NotFoundException('flow_todo_item_not_found');
    return item;
  }

  private async assertFlowInOrg(args: ScopeArgs): Promise<void> {
    const flow = await this.flowReadRepo.findOne({
      where: { flowId: args.flowId, organizationId: args.organizationId },
    });
    if (!flow) throw new NotFoundException('flow_not_found');
  }

  private async maxOpenSortOrder(args: ScopeArgs): Promise<number> {
    // Read-before-write exception — see class doc comment.
    const raw = await this.writeRepo
      .createQueryBuilder('t')
      .select('MAX(t.sortOrder)', 'max')
      .where('t.organizationId = :orgId AND t.flowId = :flowId AND t.completedAt IS NULL', {
        orgId: args.organizationId,
        flowId: args.flowId,
      })
      .getRawOne<{ max: number | string | null }>();
    // pg may hand MAX(float8) back as a string depending on type-parser config.
    return raw?.max === null || raw?.max === undefined ? 0 : Number(raw.max);
  }

  private namesOn(organizationId: string, items: FlowTodoItem[]) {
    return namesOfMembers(
      this.readRepo.manager,
      organizationId,
      items.flatMap((i) => [i.createdByUserId, i.completedByUserId]),
    );
  }

  private eventPayload(item: FlowTodoItem, actorUserId: string) {
    return {
      organizationId: item.organizationId,
      actorUserId,
      flowId: item.flowId,
      flowTodoItemId: item.flowTodoItemId,
      kind: item.kind,
    };
  }

  private toRead(i: FlowTodoItem, nameOf: (userId: string | null) => string | null): FlowTodoItemRead {
    return {
      flowTodoItemId: i.flowTodoItemId,
      flowId: i.flowId,
      text: i.text,
      kind: i.kind,
      sortOrder: i.sortOrder,
      completedAt: i.completedAt ? i.completedAt.toISOString() : null,
      completedByUserId: i.completedByUserId,
      completedByName: nameOf(i.completedByUserId),
      createdByUserId: i.createdByUserId,
      createdByName: nameOf(i.createdByUserId) ?? '',
      createdAt: i.createdAt.toISOString(),
      updatedAt: i.updatedAt.toISOString(),
    };
  }
}
