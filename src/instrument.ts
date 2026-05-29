/**
 * OpenTelemetry bootstrap — loaded via `node --import ./dist/instrument.js`
 * (see package.json `start:prod` / `start:dev`).
 *
 * Under native ESM, every `import` in main.ts is hoisted and evaluated before
 * any top-level statement, so calling `initTracing()` from inside main.ts would
 * register the auto-instrumentation hooks AFTER the instrumented libraries
 * (pg, http, ioredis, express, …) are already loaded — too late to patch them.
 * Loading this module with `--import` runs it before the main module graph is
 * evaluated, so OTEL registers its require-in-the-middle (CJS) and
 * import-in-the-middle (ESM) hooks first and instrumentation lands correctly.
 *
 * `initTracing` itself early-returns unless `OTEL_ENABLED === 'true'`, so when
 * OTEL is off (the production default) this bootstrap is a no-op — same
 * behavior as before the ESM migration.
 */
import { initTracing } from './tracing.js';

initTracing('kf-svc');
