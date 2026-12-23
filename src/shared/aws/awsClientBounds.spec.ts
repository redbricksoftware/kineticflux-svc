import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AWS_CLIENT_BOUNDS, AWS_CONNECTION_TIMEOUT_MS, AWS_MAX_ATTEMPTS, AWS_REQUEST_TIMEOUT_MS, uploadBounds } from './awsClientBounds.js';

const SRC_ROOT = new URL('../../', import.meta.url).pathname;

/** Every `.ts` under src/, excluding tests. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      sourceFiles(full, out);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.spec.ts') && !entry.endsWith('.int-spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('AWS_CLIENT_BOUNDS', () => {
  it('bounds both connect and request, and caps total attempts', () => {
    expect(AWS_CONNECTION_TIMEOUT_MS).toBeGreaterThan(0);
    expect(AWS_REQUEST_TIMEOUT_MS).toBeGreaterThan(0);
    expect(AWS_MAX_ATTEMPTS).toBeGreaterThanOrEqual(1);
    expect(AWS_CLIENT_BOUNDS).toEqual({
      requestHandler: { connectionTimeout: AWS_CONNECTION_TIMEOUT_MS, requestTimeout: AWS_REQUEST_TIMEOUT_MS, throwOnRequestTimeout: true },
      maxAttempts: AWS_MAX_ATTEMPTS,
    });
  });

  /**
   * RES-SVC-10 drift gate. Two AWS clients were hardened by hand-copying an
   * inline `requestHandler` literal; three later ones were added without it and
   * silently inherited smithy's no-request-timeout default. Per-client mock
   * assertions cannot catch the SIXTH client — only a scan of the construction
   * sites can. If this fails, the new client needs `...AWS_CLIENT_BOUNDS`.
   */
  it('is spread into EVERY AWS SDK client construction in src/', () => {
    const ctorPattern = /new\s+(S3Client|SESClient|SESv2Client|SNSClient|SQSClient|DynamoDBClient)\s*\(/g;
    const unbounded: string[] = [];
    let constructionSites = 0;

    for (const file of sourceFiles(SRC_ROOT)) {
      const text = readFileSync(file, 'utf-8');
      for (const match of text.matchAll(ctorPattern)) {
        constructionSites += 1;
        // The config object literal runs to the matching close paren; scanning
        // a generous window past the match is enough to see the spread without
        // needing a parser, and a config longer than this would be a smell.
        const window = text.slice(match.index, match.index + 800);
        if (!window.includes('AWS_CLIENT_BOUNDS')) {
          unbounded.push(`${file.replace(SRC_ROOT, 'src/')} — ${match[1]}`);
        }
      }
    }

    expect(unbounded).toEqual([]);
    // Negative control: if the pattern ever stops matching anything, the
    // assertion above passes vacuously. Pin the floor at the five clients that
    // exist today (S3 × 4 + SES × 1).
    expect(constructionSites).toBeGreaterThanOrEqual(5);
  });
});

describe('uploadBounds', () => {
  const MB = 1_000_000;
  const timeout = () => jest.spyOn(AbortSignal, 'timeout');
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['a small body', 100, undefined, 15_001, 30_001],
    ['40 MB', 40 * MB, undefined, 60_000, 110_000],
    ['40 MB, within half of the threshold of the reaper', 40 * MB, 150_000, 60_000, 110_000],
    ['100 MB, for which that is short: one attempt with all of the time', 100 * MB, 150_000, 150_000, 150_000],
    ['a small body with little time: still two attempts', 100, 2_000, 1_000, 2_000],
  ])('%s', (_what, bytes, atMostMs, attempt, total) => {
    const signal = timeout();
    expect(uploadBounds(bytes, atMostMs).requestTimeout).toBe(attempt);
    expect(signal).toHaveBeenCalledWith(total);
  });

  it('leaves a store that takes 1 MB/s the time for every body that fits into the whole time', () => {
    timeout();
    for (let mb = 1; mb <= 100; mb++) expect(uploadBounds(mb * MB, 150_000).requestTimeout).toBeGreaterThanOrEqual(1.4 * mb * 1_000);
  });
});
