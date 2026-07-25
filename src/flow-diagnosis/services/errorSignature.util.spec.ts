import { computeErrorSignature } from './errorSignature.util.js';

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
    expect(
      computeErrorSignature({ ...base, failingVertices: [{ vertexId: 'v-2', componentId: 'core.json-transform', errorCode: null }] }),
    ).not.toBe(computeErrorSignature(base));
  });

  it('tolerates null/empty fields', () => {
    expect(() => computeErrorSignature({ failingVertices: [] })).not.toThrow();
  });
});
