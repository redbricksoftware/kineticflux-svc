import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SignatureStrategyENUM, Trigger, TriggerKindENUM, TriggerWithSecretDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { TriggerCrudService } from '../services/triggerCrud.service';
import { TriggersAdminController } from './triggersAdmin.controller';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ACTOR = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const TRIGGER_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

const USER = {
  sub: ACTOR,
  username: 'test',
  tokenVersion: 1,
  userPermissions: [],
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

      const result = await controller.rotateByVertex(ORG, FLOW_ID, 'wh1', USER);

      expect(crud.findByVertex).toHaveBeenCalledWith(ORG, FLOW_ID, 'wh1');
      expect(crud.update).toHaveBeenCalledWith(ORG, FLOW_ID, TRIGGER_ID, { rotateSecret: true }, ACTOR);
      expect(result.signingSecret).toBe(newSecret);
    });

    it('propagates NotFoundException when no trigger exists for the vertex', async () => {
      crud.findByVertex.mockRejectedValueOnce(new NotFoundException('No trigger for vertex missing in flow ' + FLOW_ID));

      await expect(controller.rotateByVertex(ORG, FLOW_ID, 'missing', USER)).rejects.toBeInstanceOf(NotFoundException);
      expect(crud.update).not.toHaveBeenCalled();
    });
  });
});
