import { LessThan } from 'typeorm';
import { Test } from '@nestjs/testing';
import { getRepositoryToken, getDataSourceToken } from '@nestjs/typeorm';
import { Conversation } from '@kineticflux/shared-dto/conversations/conversation.entity';
import { ConversationMessage } from '@kineticflux/shared-dto/conversations/conversationMessage.entity';
import { ChannelKindENUM, ConversationRoleENUM } from '@kineticflux/shared-dto/enums/conversation.enum';
import { ConversationService } from './conversation.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

describe('ConversationService (unit)', () => {
  /**
   * svc-15-F7: these unit tests exercise wiring (emit, return shape) but cannot
   * prove seq monotonicity under concurrent appends — the pessimistic_write lock
   * and COALESCE(MAX(seq)) query are both mocked here.  The correctness invariant
   * (contiguous non-colliding seqs under concurrent writers) requires an
   * integration test against a real Postgres instance.  Until that integration
   * test exists, this comment documents the known coverage gap.
   */
  it('emits conversation.message.appended on append', async () => {
    const emit = jest.fn();
    const fakeManager = {
      upsert: jest.fn().mockResolvedValue({ identifiers: [{ conversationId: 'c1' }] }),
      findOne: jest.fn().mockResolvedValue({ conversationId: 'c1', summarizedThroughSeq: 0 }),
      query: jest.fn().mockResolvedValue([{ max: 2 }]),
      create: jest.fn((_e: unknown, v: unknown) => v),
      save: jest.fn((_e: unknown, v: unknown) => Promise.resolve(v)),
      update: jest.fn().mockResolvedValue({}),
    };
    const fakeDs = {
      transaction: (cb: (m: typeof fakeManager) => Promise<unknown>) => cb(fakeManager),
      getRepository: () => ({ update: jest.fn() }),
    };
    const mod = await Test.createTestingModule({
      providers: [
        ConversationService,
        { provide: getDataSourceToken(), useValue: fakeDs },
        { provide: getRepositoryToken(ConversationMessage), useValue: {} },
        { provide: getRepositoryToken(Conversation), useValue: {} },
        { provide: KFEventEmitterV2, useValue: { emit } },
      ],
    }).compile();
    const svc = mod.get(ConversationService);
    const res = await svc.append({
      organizationId: 'o1',
      sessionId: 's',
      flowId: 'f',
      flowRunId: 'r',
      channelKind: ChannelKindENUM.SLACK,
      channelRef: {},
      messages: [{ role: ConversationRoleENUM.USER, text: 'hi' }],
    });
    expect(res.conversationId).toBe('c1');
    expect(res.appendedSeqs).toEqual([3]);
    expect(emit).toHaveBeenCalledWith('conversation.message.appended', expect.objectContaining({ organizationId: 'o1' }));
  });

  it('passes pessimistic_write lock to findOne inside the append transaction', async () => {
    // svc-15-F7: at least verify that the lock mode is wired correctly at the
    // unit level; a real Postgres integration test is needed to prove monotonicity.
    const findOne = jest.fn().mockResolvedValue({ conversationId: 'c1', summarizedThroughSeq: 0 });
    const fakeManager = {
      upsert: jest.fn().mockResolvedValue({}),
      findOne,
      query: jest.fn().mockResolvedValue([{ max: 0 }]),
      create: jest.fn((_e: unknown, v: unknown) => v),
      save: jest.fn((_e: unknown, v: unknown) => Promise.resolve(v)),
      update: jest.fn().mockResolvedValue({}),
    };
    const fakeDs = {
      transaction: (cb: (m: typeof fakeManager) => Promise<unknown>) => cb(fakeManager),
      getRepository: () => ({ update: jest.fn() }),
    };
    const mod = await Test.createTestingModule({
      providers: [
        ConversationService,
        { provide: getDataSourceToken(), useValue: fakeDs },
        { provide: getRepositoryToken(ConversationMessage), useValue: {} },
        { provide: getRepositoryToken(Conversation), useValue: {} },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    const svc = mod.get(ConversationService);
    await svc.append({ organizationId: 'o1', sessionId: 's', flowId: 'f', flowRunId: 'r', channelKind: ChannelKindENUM.SLACK, channelRef: {}, messages: [{ role: ConversationRoleENUM.USER, text: 'hi' }] });

    expect(findOne).toHaveBeenCalledWith(Conversation, expect.objectContaining({ lock: { mode: 'pessimistic_write' } }));
  });

  it('loadWindow returns empty result when conversation not found', async () => {
    const fakeConvoRead = {
      findOne: jest.fn().mockResolvedValue(null),
    };
    const fakeDs = {
      transaction: jest.fn(),
      getRepository: () => ({ update: jest.fn() }),
    };
    const mod = await Test.createTestingModule({
      providers: [
        ConversationService,
        { provide: getDataSourceToken(), useValue: fakeDs },
        { provide: getRepositoryToken(ConversationMessage), useValue: {} },
        { provide: getRepositoryToken(Conversation), useValue: fakeConvoRead },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    const svc = mod.get(ConversationService);
    const result = await svc.loadWindow({ organizationId: 'o1', sessionId: 's', flowId: 'f', n: 10, order: 'ASC' });
    expect(result.conversationId).toBe('');
    expect(result.messages).toEqual([]);
    expect(result.hasMore).toBe(false);
  });

  it('loadWindow filters summarized messages and orders ASC', async () => {
    const convo = { conversationId: 'c1', summarizedThroughSeq: 2, summary: 'sum', lastMessageAt: new Date() };
    const msgs = [
      { seq: 5, role: ConversationRoleENUM.ASSISTANT, senderName: null, senderPrincipalId: null, text: 'five', contentBlocks: null },
      { seq: 4, role: ConversationRoleENUM.USER, senderName: null, senderPrincipalId: null, text: 'four', contentBlocks: null },
      { seq: 3, role: ConversationRoleENUM.USER, senderName: null, senderPrincipalId: null, text: 'three', contentBlocks: null },
      // seq=2 is at the summarized watermark — filtered out
      { seq: 2, role: ConversationRoleENUM.USER, senderName: null, senderPrincipalId: null, text: 'two', contentBlocks: null },
    ];
    const fakeConvoRead = { findOne: jest.fn().mockResolvedValue(convo) };
    const fakeMsgsRead = {
      find: jest.fn().mockResolvedValue(msgs),
    };
    const fakeDs = {
      transaction: jest.fn(),
      getRepository: () => ({ update: jest.fn() }),
    };
    const mod = await Test.createTestingModule({
      providers: [
        ConversationService,
        { provide: getDataSourceToken(), useValue: fakeDs },
        { provide: getRepositoryToken(ConversationMessage), useValue: fakeMsgsRead },
        { provide: getRepositoryToken(Conversation), useValue: fakeConvoRead },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    const svc = mod.get(ConversationService);
    const result = await svc.loadWindow({ organizationId: 'o1', sessionId: 's', flowId: 'f', n: 5, order: 'ASC' });
    expect(result.conversationId).toBe('c1');
    expect(result.summary).toBe('sum');
    // seq=2 filtered out (not > summarizedThroughSeq=2), remaining: seq 5,4,3 → ASC → 3,4,5
    expect(result.messages.map((m) => m.seq)).toEqual([3, 4, 5]);
    expect(result.hasMore).toBe(false);
  });

  it('loadWindow never returns more than 200 messages, but still answers an older runner that asks for 201', async () => {
    const find = jest.fn().mockResolvedValue(Array.from({ length: 201 }, (_, i) => ({ seq: 300 - i, role: ConversationRoleENUM.USER, text: 't' })));
    const mod = await Test.createTestingModule({
      providers: [
        ConversationService,
        { provide: getDataSourceToken(), useValue: {} },
        { provide: getRepositoryToken(ConversationMessage), useValue: { find } },
        { provide: getRepositoryToken(Conversation), useValue: { findOne: jest.fn().mockResolvedValue({ conversationId: 'c1', summarizedThroughSeq: 0, summary: null }) } },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    const result = await mod.get(ConversationService).loadWindow({ organizationId: 'o1', sessionId: 's', flowId: 'f', n: 201, order: 'ASC' });
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ take: 201 }));
    expect(result.messages).toHaveLength(200);
    expect(result.hasMore).toBe(true);
    expect(result).not.toHaveProperty('afterSeq');
  });

  it('loadWindow answers a seq that no message can have with an empty window: Postgres would refuse it (svc-923-02)', async () => {
    const find = jest.fn().mockResolvedValue([]);
    const mod = await Test.createTestingModule({
      providers: [
        ConversationService,
        { provide: getDataSourceToken(), useValue: {} },
        { provide: getRepositoryToken(ConversationMessage), useValue: { find } },
        { provide: getRepositoryToken(Conversation), useValue: { findOne: jest.fn().mockResolvedValue({ conversationId: 'c1', summarizedThroughSeq: 0, summary: null }) } },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    const result = await mod.get(ConversationService).loadWindow({ organizationId: 'o1', sessionId: 's', flowId: 'f', n: 5, order: 'ASC', afterSeq: 2 ** 31 });
    const [{ where }] = find.mock.calls[0] as [{ where: { seq: { value: number } } }];
    expect(where.seq.value).toBe(2 ** 31 - 1);
    expect(result).toMatchObject({ messages: [], hasMore: false, afterSeq: 2 ** 31 });
  });

  it('saveSummary calls update and emits conversation.summarized', async () => {
    const update = jest.fn().mockResolvedValue({ affected: 1 });
    const emit = jest.fn();
    const fakeDs = {
      transaction: jest.fn(),
      getRepository: () => ({ update }),
    };
    const mod = await Test.createTestingModule({
      providers: [
        ConversationService,
        { provide: getDataSourceToken(), useValue: fakeDs },
        { provide: getRepositoryToken(ConversationMessage), useValue: {} },
        { provide: getRepositoryToken(Conversation), useValue: {} },
        { provide: KFEventEmitterV2, useValue: { emit } },
      ],
    }).compile();
    const svc = mod.get(ConversationService);
    await svc.saveSummary({ organizationId: 'o1', conversationId: 'c1', summary: 'The summary', summarizedThroughSeq: 5 });
    expect(update).toHaveBeenCalledWith({ conversationId: 'c1', organizationId: 'o1', summarizedThroughSeq: LessThan(5) }, { summary: 'The summary', summarizedThroughSeq: 5 });
    expect(emit).toHaveBeenCalledWith('conversation.summarized', expect.objectContaining({ organizationId: 'o1', conversationId: 'c1', summarizedThroughSeq: 5 }));

    // svc-046-02: a slower run comes with less than what is stored.
    emit.mockClear();
    update.mockResolvedValue({ affected: 0 });
    await svc.saveSummary({ organizationId: 'o1', conversationId: 'c1', summary: 'Older', summarizedThroughSeq: 3 });
    expect(emit).not.toHaveBeenCalled();
  });
});
