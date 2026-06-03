import { assertDbProductionConfig } from './dbStartupAssertions.js';

/**
 * Tests for `assertDbProductionConfig`. Exercises the three key cases:
 *  1. prod + partial DB_READ_* (some set, some not) → throws
 *  2. prod + no DB_READ_* set at all → does NOT throw (writer fallback is correct)
 *  3. prod + full DB_READ_* set → does NOT throw
 * Plus the writer-required-var assertions and the dev no-op.
 *
 * Each test restores the original env to avoid cross-test pollution.
 */

/** Apply overrides, run fn, then restore the original values. */
function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = process.env[key];
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
  try {
    fn();
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  }
}

const prodWriterVars: Record<string, string> = {
  DB_HOST: 'db.prod.example.com',
  DB_NAME: 'kineticflux_prod',
  DB_USER: 'svc_user',
  DB_PASSWORD: 'hunter2',
  NODE_ENV: 'production',
};

const fullReadVars: Record<string, string> = {
  DB_READ_HOST: 'replica.prod.example.com',
  DB_READ_NAME: 'kineticflux_prod',
  DB_READ_USER: 'svc_reader',
  DB_READ_PASSWORD: 'readsecret',
};

describe('assertDbProductionConfig', () => {
  it('is a no-op outside production', () => {
    withEnv({ NODE_ENV: 'development', DB_HOST: undefined, DB_NAME: undefined, DB_USER: undefined, DB_PASSWORD: undefined }, () => {
      expect(() => assertDbProductionConfig()).not.toThrow();
    });
  });

  it('throws in production when DB_HOST is missing', () => {
    withEnv({ ...prodWriterVars, DB_HOST: undefined }, () => {
      expect(() => assertDbProductionConfig()).toThrow(/DB_HOST/);
    });
  });

  it('throws in production when DB_PASSWORD is missing', () => {
    withEnv({ ...prodWriterVars, DB_PASSWORD: undefined }, () => {
      expect(() => assertDbProductionConfig()).toThrow(/DB_PASSWORD/);
    });
  });

  it('throws in production when DB_NAME is missing', () => {
    withEnv({ ...prodWriterVars, DB_NAME: undefined }, () => {
      expect(() => assertDbProductionConfig()).toThrow(/DB_NAME/);
    });
  });

  it('prod + all writer vars set + no DB_READ_* → does NOT throw (single-DB deploy, reader falls back to writer)', () => {
    // Ensure no DB_READ_* vars bleed in from the test environment.
    withEnv({ ...prodWriterVars, DB_READ_HOST: undefined, DB_READ_NAME: undefined, DB_READ_USER: undefined, DB_READ_PASSWORD: undefined }, () => {
      expect(() => assertDbProductionConfig()).not.toThrow();
    });
  });

  it('prod + partial DB_READ_* (only host set) → throws (incomplete replica config)', () => {
    withEnv({ ...prodWriterVars, ...fullReadVars, DB_READ_NAME: undefined, DB_READ_USER: undefined, DB_READ_PASSWORD: undefined }, () => {
      expect(() => assertDbProductionConfig()).toThrow(/DB_READ_/);
    });
  });

  it('prod + partial DB_READ_* (host + name set, user + password missing) → throws', () => {
    withEnv({ ...prodWriterVars, DB_READ_HOST: 'replica.prod.example.com', DB_READ_NAME: 'kineticflux_prod', DB_READ_USER: undefined, DB_READ_PASSWORD: undefined }, () => {
      expect(() => assertDbProductionConfig()).toThrow(/DB_READ_USER|DB_READ_PASSWORD/);
    });
  });

  it('prod + full DB_READ_* set → does NOT throw (explicit replica config)', () => {
    withEnv({ ...prodWriterVars, ...fullReadVars }, () => {
      expect(() => assertDbProductionConfig()).not.toThrow();
    });
  });
});
