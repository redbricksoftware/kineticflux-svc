import { type Type, ValidationPipe } from '@nestjs/common';
import { InitOrgVaultDTO } from './initOrgVault.dto.js';
import { RecoverOrgVaultDTO } from './recoverOrgVault.dto.js';
import { ResumeRotateOrgVaultDTO } from './resumeRotation.dto.js';
import { RotateCommitDTO } from './rotateCommit.dto.js';
import { RotateOrgVaultDTO } from './rotateOrgVault.dto.js';
import { RotatePreviewDTO } from './rotatePreview.dto.js';

describe('nobody chooses the token of a vault (D80, svc-078-03)', () => {
  // As in main.ts.
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const read = (metatype: Type<unknown>, body: object): Promise<unknown> => pipe.transform(body, { type: 'body', metatype }) as Promise<unknown>;
  const currentToken = 'the-token-that-is-in-use-now-0123456789';
  const chosen = 'Correct-Horse-Battery-Staple-9274-of-the-customer';

  it.each<[string, Type<unknown>, object, string]>([
    ['initialize', InitOrgVaultDTO, {}, 'orgToken'],
    ['rotate', RotateOrgVaultDTO, { currentToken }, 'newToken'],
    ['rotate/preview', RotatePreviewDTO, { currentToken }, 'newToken'],
    ['recover', RecoverOrgVaultDTO, { shares: ['a', 'b'] }, 'newToken'],
  ])('%s refuses one, and works without', async (_route, dto, body, field) => {
    await expect(read(dto, { ...body, [field]: chosen })).rejects.toMatchObject({ status: 400, response: { message: [`property ${field} should not exist`] } });
    await expect(read(dto, body)).resolves.toEqual(body);
  });

  it.each<[string, Type<unknown>]>([
    ['rotate/commit', RotateCommitDTO],
    ['resume-rotation', ResumeRotateOrgVaultDTO],
  ])('%s still takes the new token of the change in progress', async (_route, dto) => {
    await expect(read(dto, { currentToken, newToken: chosen })).resolves.toEqual({ currentToken, newToken: chosen });
  });
});
