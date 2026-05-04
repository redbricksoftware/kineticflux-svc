import { ForbiddenException } from '@nestjs/common';
import { AssistModeENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistConfigService } from './assist-config.service';

describe('AssistConfigService.validateModeTransition', () => {
  let svc: AssistConfigService;
  beforeEach(() => {
    // Construct with nulls for deps we don't exercise here. The dispatch table
    // for transitions is pure — no repos, vault, or events touched.
    svc = new AssistConfigService(
      null as never, null as never, null as never, null as never,
      null as never, null as never, null as never,
    );
  });

  const orgPerms = [PermissionENUM.ASSIST_ORG_CONFIGURE];
  const platformPerms = [PermissionENUM.ASSIST_PLATFORM_CONFIGURE, PermissionENUM.ASSIST_ORG_CONFIGURE];

  // Allowed for any actor (descents)
  test.each([
    [AssistModeENUM.PLATFORM_KEY, AssistModeENUM.ORG_KEY],
    [AssistModeENUM.PLATFORM_KEY, AssistModeENUM.DISABLED],
    [AssistModeENUM.ORG_KEY, AssistModeENUM.DISABLED],
  ])('org admin can transition %s → %s', (from, to) => {
    expect(() => svc.validateModeTransition(orgPerms, from, to)).not.toThrow();
  });

  // Disallowed for org admin (ascents)
  test.each([
    [AssistModeENUM.ORG_KEY, AssistModeENUM.PLATFORM_KEY],
    [AssistModeENUM.DISABLED, AssistModeENUM.ORG_KEY],
    [AssistModeENUM.DISABLED, AssistModeENUM.PLATFORM_KEY],
  ])('org admin CANNOT transition %s → %s', (from, to) => {
    expect(() => svc.validateModeTransition(orgPerms, from, to)).toThrow(ForbiddenException);
  });

  // Platform admin can do anything
  test.each([
    [AssistModeENUM.ORG_KEY, AssistModeENUM.PLATFORM_KEY],
    [AssistModeENUM.DISABLED, AssistModeENUM.PLATFORM_KEY],
    [AssistModeENUM.DISABLED, AssistModeENUM.ORG_KEY],
    [AssistModeENUM.PLATFORM_KEY, AssistModeENUM.DISABLED],
  ])('platform admin can transition %s → %s', (from, to) => {
    expect(() => svc.validateModeTransition(platformPerms, from, to)).not.toThrow();
  });

  it('treats from===to as a no-op', () => {
    expect(() => svc.validateModeTransition(orgPerms, AssistModeENUM.DISABLED, AssistModeENUM.DISABLED)).not.toThrow();
  });
});
