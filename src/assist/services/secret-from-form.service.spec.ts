import { SecretFromFormService } from './secret-from-form.service';

describe('SecretFromFormService', () => {
  it('encrypts via SecretRefsService, emits assist.secret.created_from_form, and returns variableName', async () => {
    const secretRefs = {
      createFromForm: jest
        .fn()
        .mockResolvedValue({ variableName: 'KF_VAR_my_key_xyz', secretRefId: 'sr-1' }),
    };
    const events = { emit: jest.fn() };
    const svc = new SecretFromFormService(secretRefs as never, events as never);

    const r = await svc.create('org-1', 'flow-1', 'user-1', {
      messageId: 'm-1',
      callId: 'c-1',
      fieldName: 'apiKey',
      secretValue: 'plaintext-secret',
      displayName: 'My key',
    });

    expect(r).toEqual({ variableName: 'KF_VAR_my_key_xyz' });
    expect(secretRefs.createFromForm).toHaveBeenCalledWith(
      'org-1',
      'flow-1',
      'user-1',
      'plaintext-secret',
      'My key',
    );
    expect(events.emit).toHaveBeenCalledWith(
      'assist.secret.created_from_form',
      expect.objectContaining({
        secretRefId: 'sr-1',
        organizationId: 'org-1',
        flowId: 'flow-1',
        actorUserId: 'user-1',
      }),
    );
  });
});
