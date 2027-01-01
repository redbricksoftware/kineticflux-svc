import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PermissionENUM, SignatureStrategyENUM, Trigger, TriggerKindENUM, TriggerWithSecretDTO } from '@kineticflux/shared-dto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { SetTriggerSigningSecretDTO } from '../dto/setTriggerSigningSecret.dto.js';
import { TriggerCrudService } from '../services/triggerCrud.service.js';
import { WebhookDeliveryListService } from '../services/webhookDeliveryList.service.js';
import { WebhookHandshakeService } from '../services/webhookHandshake.service.js';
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
    setSigningSecret: jest.fn(),
    softDelete: jest.fn(),
  };

  beforeEach(async () => {
    crud.create.mockReset();
    crud.list.mockReset();
    crud.findOne.mockReset();
    crud.findByVertex.mockReset();
    crud.update.mockReset();
    crud.setSigningSecret.mockReset();
    crud.softDelete.mockReset();

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [TriggersAdminController],
      providers: [
        { provide: TriggerCrudService, useValue: crud },
        { provide: WebhookHandshakeService, useValue: { list: jest.fn(), forget: jest.fn() } },
        { provide: WebhookDeliveryListService, useValue: {} },
      ],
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

  // ─── HIGH-1: vendor-secret intake ────────────────────────────────────────

  describe('PUT /:triggerId/signing-secret', () => {
    const VENDOR_SECRET = 'whsec_9d1f4b7a2c8e6501fa3b9c7d2e4f6a80';

    it('passes the org/flow/trigger scope and the acting user through to the service', async () => {
      crud.setSigningSecret.mockResolvedValueOnce(undefined);

      await controller.setSigningSecret(ORG, FLOW_ID, TRIGGER_ID, { signingSecret: VENDOR_SECRET }, USER);

      expect(crud.setSigningSecret).toHaveBeenCalledWith(ORG, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR);
    });

    it('returns nothing — the supplied secret is never echoed back', async () => {
      crud.setSigningSecret.mockResolvedValueOnce(undefined);

      const result = await controller.setSigningSecret(ORG, FLOW_ID, TRIGGER_ID, { signingSecret: VENDOR_SECRET }, USER);

      expect(result).toBeUndefined();
    });

    // Handlers are read off the prototype as plain values (never as bound
    // methods) so the route metadata can be inspected without invoking them.
    const handler = (name: string): object => (TriggersAdminController.prototype as unknown as Record<string, object>)[name];

    it('is declared with @HttpCode(204) so no body is ever serialised', () => {
      // Reflected rather than asserted on a response object: the guarantee we
      // care about is structural (204 = no body), not incidental to a mock.
      expect(Reflect.getMetadata('__httpCode__', handler('setSigningSecret'))).toBe(204);
    });

    it('requires FLOW_EDIT — the same permission as trigger create/patch/rotate/delete', () => {
      const required = Reflect.getMetadata('permissions', handler('setSigningSecret')) as unknown;
      expect(required).toEqual([PermissionENUM.FLOW_EDIT]);
      // Pinned against a sibling route so a future permission rename cannot let
      // these two drift apart silently.
      expect(required).toEqual(Reflect.getMetadata('permissions', handler('update')));
    });

    it('propagates the service refusal for a platform-minted trigger', async () => {
      crud.setSigningSecret.mockRejectedValueOnce(new BadRequestException({ error: 'trigger_secret_is_platform_minted' }));

      await expect(controller.setSigningSecret(ORG, FLOW_ID, TRIGGER_ID, { signingSecret: VENDOR_SECRET }, USER)).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});

// ─── DTO validation (HIGH-1) ───────────────────────────────────────────────

describe('SetTriggerSigningSecretDTO', () => {
  async function validateDto(raw: unknown): Promise<string[]> {
    const instance = plainToInstance(SetTriggerSigningSecretDTO, raw);
    const errors = await validate(instance);
    return errors.flatMap((e) => Object.keys(e.constraints ?? {}));
  }

  it('accepts every shipped vendor secret shape', async () => {
    for (const value of [
      'whsec_9d1f4b7a2c8e6501fa3b9c7d2e4f6a80', // stripe
      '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', // shopify
      'aGVsbG8gd29ybGQgdGhpcyBpcyBiYXNlNjQhIQ==', // airtable macSecretBase64
      'secret_' + '9aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789abc', // notion
      '0123456789abcdef0123456789abcdef', // zoom / monday hex
    ]) {
      expect({ value, errors: await validateDto({ signingSecret: value }) }).toEqual({ value, errors: [] });
    }
  });

  it('trims surrounding whitespace from a dashboard paste before validating', async () => {
    const instance = plainToInstance(SetTriggerSigningSecretDTO, { signingSecret: `  whsec_9d1f4b7a2c8e6501fa3b9c7d2e4f6a80\n` });
    expect(await validate(instance)).toEqual([]);
    expect(instance.signingSecret).toBe('whsec_9d1f4b7a2c8e6501fa3b9c7d2e4f6a80');
  });

  it('rejects an empty / too-short value', async () => {
    expect(await validateDto({ signingSecret: '' })).toContain('isLength');
    expect(await validateDto({ signingSecret: 'short' })).toContain('isLength');
  });

  it('rejects an over-long value (bounded storage)', async () => {
    expect(await validateDto({ signingSecret: 'a'.repeat(513) })).toContain('isLength');
  });

  it('rejects embedded whitespace, CR/LF and control characters (log/header-injection shapes)', async () => {
    for (const value of ['abcdefghijklmnop qrstuvwxyz', 'abcdefghijklmnop\nqrstuvwxyz', 'abcdefghijklmnop\r\nqrstuvwxyz', 'abcdefghijklmnop qrstuvwxyz']) {
      expect({ value, errors: await validateDto({ signingSecret: value }) }).toEqual({ value, errors: ['matches'] });
    }
  });

  it('rejects a non-string', async () => {
    expect(await validateDto({ signingSecret: 1234567890123456 })).toContain('isString');
    expect(await validateDto({})).toContain('isString');
  });

  it('never puts the value into a validation message (no echo on the error path)', async () => {
    const instance = plainToInstance(SetTriggerSigningSecretDTO, { signingSecret: 'sup3r seKret with spaces' });
    const messages = (await validate(instance)).flatMap((e) => Object.values(e.constraints ?? {}));
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      expect(message).not.toContain('sup3r');
    }
  });
});
