import { computeErrorSignature, normalizeErrorMessage } from './errorSignature.util.js';

const base = {
  errorType: 'ComponentError',
  errorCode: 'HTTP_500',
  message: 'Request 3f2a… failed after 3 tries at 2026-07-19T04:00:00Z for https://api.x.com/v1/users/42',
  failingVertices: [{ vertexId: 'v-1', componentId: 'kineticflux.http_request', errorCode: 'HTTP_500' }],
};

describe('computeErrorSignature', () => {
  it('is deterministic', () => {
    expect(computeErrorSignature(base)).toBe(computeErrorSignature({ ...base }));
  });

  it('ignores volatile tokens (uuids, numbers, timestamps, urls)', () => {
    const b = {
      ...base,
      message: 'Request 9c1d… failed after 7 tries at 2026-07-20T09:30:11Z for https://api.x.com/v1/users/77',
    };
    expect(computeErrorSignature(b)).toBe(computeErrorSignature(base));
  });

  it('differs on error type / code / vertex', () => {
    expect(computeErrorSignature({ ...base, errorType: 'TimeoutError' })).not.toBe(computeErrorSignature(base));
    expect(computeErrorSignature({ ...base, failingVertices: [{ vertexId: 'v-2', componentId: 'core.json-transform', errorCode: null }] })).not.toBe(computeErrorSignature(base));
  });

  it('tolerates null/empty fields', () => {
    expect(() => computeErrorSignature({ failingVertices: [] })).not.toThrow();
  });

  it('counts a step once, however many iterations of the loop failed in it (svc-051-05, svc-052-04)', () => {
    const [step] = base.failingVertices;
    const other = { ...step, vertexId: 'v-0' };
    const once = computeErrorSignature({ ...base, failingVertices: [step, other] });
    expect(computeErrorSignature({ ...base, failingVertices: [other, step, step, step] })).toBe(once);
    expect(computeErrorSignature({ ...base, failingVertices: [step, other, { ...step, errorCode: 'HTTP_429' }] })).not.toBe(once);
  });
});

// svc-052-05
describe('normalizeErrorMessage', () => {
  it.each([
    ['{"type":"error","error":{"type":"overloaded_error"},"request_id":"req_011CabCdEfGhIjKlMnOpQrSt"}', '{"type":"error","error":{"type":"overloaded_error"},"request_id":"req_018XyZ9k2LmNoPqRsTuVwXy"}'],
    ['No such charge: ch_3NqLk2eZvKYlo2C1abcdEFGH', 'No such charge: ch_1Mz9PqeZvKYlo2C0ijklMNOP'],
    ['Access Denied (RequestId: 8GH2KD93JQ01ABCD)', 'Access Denied (RequestId: Q7B1ZX55TT9KLM20)'],
    ['trace Root=1-67891233-abcdef012345678912345678 failed', 'trace Root=1-67891999-0123abcdef45678912345678 failed'],
    ['job 4bf92f3577b34da6a3ce929d0e0e4736 was lost', 'job a1f9c23577b34da6a3ce929d0e0e4111 was lost'],
    ['Timed out after 1532ms', 'Timed out after 980ms'],
    ['Body of 10,240 bytes (1.5MB) is too large', 'Body of 999 bytes (12MB) is too large'],
  ])('%s', (first, second) => {
    expect(normalizeErrorMessage(first)).toBe(normalizeErrorMessage(second));
  });

  it.each([
    ['invalid_request_error: messages missing', 'invalid_api_key_error: messages missing'],
    ['model claude-sonnet-5 not found', 'model claude-haiku-5 not found'],
    ['Field customfield1 is required', 'Field customfield_a is required'],
    ['connect ECONNREFUSED', 'connect ENOTFOUND'],
  ])('keeps %s apart from %s', (first, second) => {
    expect(normalizeErrorMessage(first)).not.toBe(normalizeErrorMessage(second));
  });
});
