import { ConflictException, Logger } from '@nestjs/common';
import { AssistModeENUM, AssistOrgConfig, AssistPlatformConfig, AssistProviderENUM, Organization, PermissionENUM } from '@kineticflux/shared-dto';
import type { DataSource } from 'typeorm';
import type { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { BOOTSTRAP_PRICING } from '../../cost/pricing-table.js';
import { AssistUserConfig } from '../entities/assist-user-config.entity.js';
import { AssistConfigService } from './assist-config.service.js';
import { AssistModelRegistryService } from './assist-model-registry.service.js';
import { AssistUserConfigService } from './assist-user-config.service.js';

/**
 * A key must only ever be sent to the vendor it belongs to. These tests run the
 * real services against an in-memory database and secret store, and then ask the
 * real resolver which provider and which key a turn would use.
 */
const ORG = 'org-1';
const USER = 'user-1';
const PERMISSIONS = [PermissionENUM.ASSIST_PLATFORM_CONFIGURE, PermissionENUM.ASSIST_ORG_CONFIGURE];
const { ANTHROPIC, OPENAI } = AssistProviderENUM;

type Row = { provider: AssistProviderENUM; modelId: string; apiKeySecretRefId?: string | null; apiKeyVaultPath?: string | null };
type Body = { provider?: AssistProviderENUM; modelId?: string; apiKey?: string };
type Level = 'user' | 'organization' | 'platform';

function world(level: Level) {
  const secrets = new Map<string, string>([['old', 'ANTHROPIC-KEY']]);
  const log: string[] = [];
  const pointer = level === 'platform' ? { apiKeyVaultPath: 'old' } : { apiKeySecretRefId: 'old' };
  const state: { row: Row; beforeTransaction?: () => Promise<void>; saveError?: Error; commitError?: Error; deleteError?: Error } = { row: { provider: ANTHROPIC, modelId: 'claude-opus-5-6', ...pointer } };
  const entity = { user: AssistUserConfig, organization: AssistOrgConfig, platform: AssistPlatformConfig }[level];
  const readRow = () => Promise.resolve({ ...state.row });
  const saveRow = (row: Row) => {
    if (state.saveError) return Promise.reject(state.saveError);
    state.row = { ...row };
    log.push('row saved');
    return Promise.resolve(row);
  };
  const removeSecret = (id: string) => {
    if (state.deleteError) return Promise.reject(state.deleteError);
    log.push(`secret deleted: ${id}`);
    secrets.delete(id);
    return Promise.resolve({ hardDeleted: true });
  };

  const repo = { findOne: readRow, save: saveRow };
  const orgRepo = { findOne: () => Promise.resolve({ organizationId: ORG, assistMode: level === 'platform' ? AssistModeENUM.PLATFORM_KEY : AssistModeENUM.ORG_KEY }) };
  const dataSource = {
    transaction: async (body: (em: unknown) => Promise<unknown>) => {
      const before = state.beforeTransaction;
      state.beforeTransaction = undefined;
      await before?.();
      const result = await body({
        findOne: (target: unknown, options: { lock?: { mode: string } }) => {
          expect(target).toBe(entity);
          expect(options.lock).toEqual({ mode: 'pessimistic_write' });
          return readRow();
        },
        save: (target: unknown, row: Row) => (target === Organization ? Promise.resolve(row) : saveRow(row)),
      });
      if (state.commitError) throw state.commitError;
      return result;
    },
  };
  const vault = {
    read: (path: string) => Promise.resolve(secrets.get(path)),
    write: (path: string, value: string) => Promise.resolve(void secrets.set(path, value)),
    kvDeleteMetadata: removeSecret,
  };
  const secretRefs = {
    resolve: (_org: string, id: string) => Promise.resolve(secrets.get(id)),
    update: (_org: string, id: string, patch: { value: string }) => Promise.resolve(void secrets.set(id, patch.value)),
    create: (_org: string, dto: { name: string; value: string }) => {
      const id = `new:${dto.name}`;
      secrets.set(id, dto.value);
      return Promise.resolve({ secretRefId: id });
    },
    softDelete: (_org: string, id: string) => removeSecret(id),
  };
  const secretRefRepo = { findOne: ({ where }: { where: { secretRefId: string } }) => Promise.resolve(secrets.has(where.secretRefId) ? { secretRefId: where.secretRefId } : null) };
  const events = { emit: () => true };
  const registry = new AssistModelRegistryService({ lookup: (id: string) => BOOTSTRAP_PRICING[id] ?? null } as unknown as PricingCacheService);

  const config = new AssistConfigService(
    repo as never,
    repo as never,
    repo as never,
    repo as never,
    orgRepo as never,
    events as never,
    vault as never,
    secretRefRepo as never,
    secretRefRepo as never,
    orgRepo as never,
    dataSource as unknown as DataSource,
    secretRefs as never,
    registry,
  );
  const user = new AssistUserConfigService(repo as never, repo as never, secretRefRepo as never, secretRefRepo as never, vault as never, secretRefs as never, config, dataSource as unknown as DataSource, orgRepo as never, events as never, registry);

  const save = (body: Body): Promise<unknown> => {
    if (level === 'user') return user.upsertMyConfig(ORG, USER, body);
    if (level === 'organization') return config.updateOrgConfig(ORG, USER, PERMISSIONS, body);
    return config.updatePlatformConfig(USER, PERMISSIONS, body);
  };
  /** What the next turn would send, and to whom. */
  const inUse = async () => {
    const r = level === 'user' ? await user.resolveForUser(ORG, USER) : await config.resolveForOrg(ORG);
    return r.status === 'OK' ? [r.provider, r.modelId, r.apiKey] : [r.status];
  };
  return { state, secrets, log, save, inUse };
}

const switchToOpenAi: Body = { provider: OPENAI, modelId: 'gpt-6.2-sol', apiKey: 'OPENAI-KEY' };
const onAnthropic = [ANTHROPIC, 'claude-opus-5-6', 'ANTHROPIC-KEY'];
const onOpenAi = [OPENAI, 'gpt-6.2-sol', 'OPENAI-KEY'];

describe.each<Level>(['user', 'organization', 'platform'])('changing the provider: %s settings', (level) => {
  beforeAll(() => {
    Logger.overrideLogger(false);
  });

  it('writes a new secret, switches the row, then deletes the old secret', async () => {
    const w = world(level);
    await w.save(switchToOpenAi);
    expect(await w.inUse()).toEqual(onOpenAi);
    expect(w.log).toEqual(['row saved', 'secret deleted: old']);
    expect([...w.secrets.values()]).toEqual(['OPENAI-KEY']);
  });

  it('keeps the old provider with its own key when the row cannot be saved', async () => {
    const w = world(level);
    w.state.saveError = new Error('db down');
    await expect(w.save(switchToOpenAi)).rejects.toThrow('db down');
    expect(await w.inUse()).toEqual(onAnthropic);
    expect([...w.secrets.values()]).toEqual(['ANTHROPIC-KEY']);
  });

  it('refuses a model edit that was prepared before the switch', async () => {
    const w = world(level);
    w.state.beforeTransaction = async () => void (await w.save(switchToOpenAi));
    await expect(w.save({ modelId: 'claude-sonnet-5-6' })).rejects.toThrow(ConflictException);
    expect(await w.inUse()).toEqual(onOpenAi);
  });

  it('refuses a key change that was prepared before the switch', async () => {
    const w = world(level);
    w.state.beforeTransaction = async () => void (await w.save(switchToOpenAi));
    await expect(w.save({ apiKey: 'ANTHROPIC-KEY-2' })).rejects.toThrow(ConflictException);
    expect(await w.inUse()).toEqual(onOpenAi);
    expect([...w.secrets.values()]).toEqual(['OPENAI-KEY']);
  });

  it('keeps a model edit that lands just before a key change', async () => {
    const w = world(level);
    w.state.beforeTransaction = async () => void (await w.save({ modelId: 'claude-sonnet-5-6' }));
    await w.save({ apiKey: 'ANTHROPIC-KEY-2' });
    expect(await w.inUse()).toEqual([ANTHROPIC, 'claude-sonnet-5-6', 'ANTHROPIC-KEY-2']);
  });

  it('keeps the new secret when the commit went through but its answer was lost', async () => {
    const w = world(level);
    w.state.commitError = new Error('connection reset');
    await expect(w.save(switchToOpenAi)).rejects.toThrow('connection reset');
    expect(await w.inUse()).toEqual(onOpenAi);
  });

  it('still succeeds when the old secret cannot be deleted', async () => {
    const w = world(level);
    w.state.deleteError = new Error('vault down');
    await w.save(switchToOpenAi);
    expect(await w.inUse()).toEqual(onOpenAi);
  });
});
