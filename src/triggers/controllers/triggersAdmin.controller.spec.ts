import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SignatureStrategyENUM, Trigger, TriggerKindENUM, TriggerWithSecretDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { TriggerCrudService } from '../services/triggerCrud.service.js';
import { TriggersAdminController } from './triggersAdmin.controller.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ACTOR = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const TRIGGER_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

const USER = {
  sub: ACTOR,
  username: 'test',
  tokenVersion: 1,
  userPermissions: [],
  mustChangePassword: false,
};

function makeTrigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    triggerId: TRIGGER_ID,
    organizationId: ORG,
    flowId: FLOW_ID,
    vertexId: 'wh1',
    kind: TriggerKindENUM.WEBHOOK,
    name: null,
    enabled: true,
    config: { signatureStrategy: SignatureStrategyENUM.HMAC_SHA256 } as unknown as Record<string, unknown>,
    signingSecretRefId: 'sref-1',
    ...overrides,
  } as unknown as Trigger;
}

function makeWithSecret(plaintext: string, overrides: Partial<Trigger> = {}): TriggerWithSecretDTO {
  const row = makeTrigger(overrides);
  return {
    triggerId: row.triggerId,
    organizationId: row.organizationId,
    flowId: row.flowId,
    vertexId: row.vertexId,
    kind: row.kind,
    name: row.name,
    enabled: row.enabled,
    config: row.config,
    signingSecretRefId: row.signingSecretRefId,
    signingSecret: plaintext,
    pollingSecret: null,
    pollingSecretRefId: null,
  };
}

describe('TriggersAdminController', () => {
  let controller: TriggersAdminController;
  const crud = {
    create: jest.fn(),
    list: jest.fn(),
    findOne: jest.fn(),
    findByVertex: jest.fn(),
    update: jest.fn(),
    softDelete: jest.fn(),
  };

  beforeEach(async () => {
    crud.create.mockReset();
    crud.list.mockReset();
    crud.findOne.mockReset();
    crud.findByVertex.mockReset();
    crud.update.mockReset();
    crud.softDelete.mockReset();

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [TriggersAdminController],
      providers: [{ provide: TriggerCrudService, useValue: crud }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(TriggersAdminController);
  });

  describe('PATCH /by-vertex/:vertexId/rotate', () => {
    it('finds the trigger by vertex and rotates its secret', async () => {
      const newSecret = 'a'.repeat(64);
      const trigger = makeTrigger();
      crud.findByVertex.mockResolvedValueOnce(trigger);
      crud.update.mockResolvedValueOnce(makeWithSecret(newSecret));

      const result = await controller.rotateByVertex(ORG, FLOW_ID, 'wh1', undefined, USER);

      expect(crud.findByVertex).toHaveBeenCalledWith(ORG, FLOW_ID, 'wh1');
      expect(crud.update).toHaveBeenCalledWith(ORG, FLOW_ID, TRIGGER_ID, { rotateSecret: true, rotatePollingSecret: false }, ACTOR);
      expect(result.signingSecret).toBe(newSecret);
    });

    it('propagates NotFoundException when no trigger exists for the vertex', async () => {
      crud.findByVertex.mockRejectedValueOnce(new NotFoundException('No trigger for vertex missing in flow ' + FLOW_ID));

      await expect(controller.rotateByVertex(ORG, FLOW_ID, 'missing', undefined, USER)).rejects.toBeInstanceOf(NotFoundException);
      expect(crud.update).not.toHaveBeenCalled();
    });

    it('with no body, rotates only the signing secret', async () => {
      const trigger = makeTrigger();
      crud.findByVertex.mockResolvedValueOnce(trigger);
      crud.update.mockResolvedValueOnce(makeWithSecret('a'.repeat(64)));

      await controller.rotateByVertex(ORG, FLOW_ID, 'wh1', undefined, USER);
      expect(crud.update).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.objectContaining({ rotateSecret: true, rotatePollingSecret: false }), expect.anything());
    });

    it('with {target: "polling"}, rotates only the polling secret', async () => {
      const trigger = makeTrigger();
      crud.findByVertex.mockResolvedValueOnce(trigger);
      crud.update.mockResolvedValueOnce(makeWithSecret('a'.repeat(64)));

      await controller.rotateByVertex(ORG, FLOW_ID, 'wh1', { target: 'polling' }, USER);
      expect(crud.update).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.objectContaining({ rotateSecret: false, rotatePollingSecret: true }), expect.anything());
    });

    it('with {target: "all"}, rotates both secrets', async () => {
      const trigger = makeTrigger();
      crud.findByVertex.mockResolvedValueOnce(trigger);
      crud.update.mockResolvedValueOnce(makeWithSecret('a'.repeat(64)));

      await controller.rotateByVertex(ORG, FLOW_ID, 'wh1', { target: 'all' }, USER);
      expect(crud.update).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.objectContaining({ rotateSecret: true, rotatePollingSecret: true }), expect.anything());
    });

    it('rejects an unknown target with 400', async () => {
      const trigger = makeTrigger();
      crud.findByVertex.mockResolvedValueOnce(trigger);

      await expect(controller.rotateByVertex(ORG, FLOW_ID, 'wh1', { target: 'banana' } as unknown as Parameters<typeof controller.rotateByVertex>[3], USER)).rejects.toMatchObject({ status: 400 });
    });
  });
});
