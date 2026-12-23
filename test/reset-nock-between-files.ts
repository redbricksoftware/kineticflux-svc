// Cross-file nock isolation for the e2e tier (TRTO Task C).
//
// Each e2e suite manages its own nock interceptors, but there is no global
// reset between suite FILES that share a worker process. If one file leaves
// nock in a non-default state — a lingering interceptor, or worst of all
// `disableNetConnect()` still active — the NEXT file inherits it: its outbound
// calls get matched by a stale interceptor (surfacing as a wrong 400/404) or
// blocked outright. At `maxWorkers:1` this was masked by a single, stable file
// ORDER that happened to avoid the bad adjacencies; parallelizing the tier
// (jest-e2e.json `maxWorkers:4`) re-groups files across workers and changes
// which file precedes which, exposing the leak (eval-svc-proxy /
// assist-publish-trigger passed standalone but failed when a nock-heavy
// neighbor ran first).
//
// Fix: a root-level beforeAll (registered via setupFilesAfterEnv, so it runs
// ONCE per file BEFORE that file's own describe-level beforeAll) that resets
// nock to a clean baseline. This mirrors clean-run-events-stream.ts's beforeAll
// Redis wipe — same goal, different shared resource. nock.cleanAll() is wrapped
// by setup-env.ts to re-register the cloud-IMDS suppressors, so this stays
// compatible with the metadata-probe suppression; enableNetConnect() undoes any
// disableNetConnect() a prior file forgot to restore. A no-op for the many
// files that never touch nock.
//
// The beforeAll alone is not enough: jest gives every file its own copy of nock,
// while all copies patch the one `http` of the process. It resets only the copy
// of the file that starts, never the block that an earlier file's copy still
// holds. So each file also releases its own copy when it ends. This runs after
// the file's own afterAll hooks, whether or not they do the same.
//
// It also takes its copy off `http` (nock.restore). Otherwise the copies of all files
// that ran before in this process stay around every request, one inside the other, and
// with several of them a real connection that is destroyed stays open.
import nock from 'nock';

beforeAll(() => {
  nock.cleanAll();
  nock.enableNetConnect();
});

afterAll(() => {
  nock.cleanAll();
  nock.enableNetConnect();
  nock.restore();
});
