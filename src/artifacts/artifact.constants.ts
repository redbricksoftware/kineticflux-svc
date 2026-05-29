/**
 * Shared artifact constants.
 *
 * Extracted from run-artifact.service.ts to break the run-artifact.service ↔
 * signed-url.service import cycle: signed-url needs this sentinel, and
 * run-artifact needs SignedUrlService. Under native ESM that cycle caused a
 * module-eval TDZ ("Cannot access 'SignedUrlService' before initialization").
 * Both services now import the sentinel from this leaf module instead.
 */
export const PLATFORM_S3_SENTINEL = '__platform_s3__' as const;
