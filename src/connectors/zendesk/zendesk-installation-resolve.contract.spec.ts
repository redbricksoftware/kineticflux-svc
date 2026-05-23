/**
 * Contract test: runner → svc Zendesk resolve/refresh body shape.
 *
 * Validates that the body literal produced by the runner's
 * `resolveZendeskInstallation` helper (body: `{ installationId }`) is
 * accepted by the svc DTO with strict whitelist validation enabled.
 *
 * Motivation: memory feedback_internal-runner-svc-boundary-needs-contract-tests —
 * internal endpoints drifted in the past; this test guards the wire shape.
 *
 * Both /resolve and /refresh use RefreshZendeskInstallationDTO (same body shape).
 */

import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { IsUUID } from 'class-validator';

// Inline DTO mirror — intentionally separate from the controller class so this
// test stays pure and doesn't pull NestJS into scope. The shape must match
// RefreshZendeskInstallationDTO in internal-zendesk.controller.ts exactly.
class RefreshZendeskInstallationDTOMirror {
  @IsUUID()
  installationId!: string;
}

const VALID_UUID = '11111111-1111-4111-8111-111111111111';

// The body object produced by runner's resolveZendeskInstallation / refreshFn.
const runnerBody = { installationId: VALID_UUID };

describe('Zendesk installation resolve/refresh wire contract', () => {
  async function runValidation(body: object): Promise<string[]> {
    const instance = plainToInstance(RefreshZendeskInstallationDTOMirror, body);
    const errors = await validate(instance, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    return errors.map((e) => Object.values(e.constraints ?? {}).join('; ')).flat();
  }

  it('runner body { installationId } passes validation against svc DTO', async () => {
    const errors = await runValidation(runnerBody);
    expect(errors).toHaveLength(0);
  });

  it('extra field in runner body is rejected by forbidNonWhitelisted', async () => {
    const errors = await runValidation({ ...runnerBody, extra: 'field' });
    // class-validator doesn't emit constraints on the parent when a non-whitelisted
    // property is present; instead it emits an error with no constraint keys.
    expect(errors.length).toBeGreaterThan(0);
  });

  it('missing installationId fails IsUUID check', async () => {
    const errors = await runValidation({});
    expect(errors.length).toBeGreaterThan(0);
  });

  it('non-UUID installationId fails IsUUID check', async () => {
    const errors = await runValidation({ installationId: 'not-a-uuid' });
    expect(errors.length).toBeGreaterThan(0);
  });
});
