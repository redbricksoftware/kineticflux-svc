/**
 * The vendors that a tier can use, and the settings that hold the keys of the installation for them. The
 * runner has a client for these three only. An installation without any of them has no tiers: its steps use
 * the connections of the organization.
 */
const KEY_SETTINGS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ['KF_TIER_ANTHROPIC_KEY'],
  openai: ['KF_TIER_OPENAI_KEY'],
  // The runner refuses Bedrock without keys of its own: it never uses those of its host (svc-110-02).
  'aws-bedrock': ['KF_TIER_BEDROCK_REGION', 'KF_TIER_BEDROCK_ACCESS_KEY_ID', 'KF_TIER_BEDROCK_SECRET_ACCESS_KEY'],
};

export const TIER_PROVIDERS: readonly string[] = Object.keys(KEY_SETTINGS);

export type ReadSetting = (name: string) => string | undefined;

const fromEnvironment: ReadSetting = (name) => process.env[name];

/** The settings that are missing for this vendor; null when a tier cannot use it at all. */
export function missingKeySettings(provider: string, read: ReadSetting = fromEnvironment): readonly string[] | null {
  return Object.hasOwn(KEY_SETTINGS, provider) ? KEY_SETTINGS[provider].filter((name) => !read(name)) : null;
}

export const hasPlatformKey = (provider: string, read?: ReadSetting): boolean => missingKeySettings(provider, read)?.length === 0;
