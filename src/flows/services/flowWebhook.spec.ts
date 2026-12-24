import { assertWebhookAddress } from './flowWebhook.js';

describe('the address that a flow tells of the end of its runs (svc-122-05)', () => {
  const answerTo = async (target: 'public' | 'blocked' | 'unresolvable' | 'unanswered') => {
    const failure: unknown = await assertWebhookAddress('https://hooks.example.com/', () => Promise.resolve(target)).then(
      () => null,
      (err: unknown) => err,
    );
    return failure === null ? null : (failure as { response: { code: string } }).response.code;
  };

  it('is taken when it is public, or when DNS says nothing just now', async () => {
    expect(await answerTo('public')).toBeNull();
    expect(await answerTo('unanswered')).toBeNull();
  });

  it('is refused when it points inside or nowhere', async () => {
    expect(await answerTo('blocked')).toBe('CONNECTOR_HOST_NOT_ALLOWED');
    expect(await answerTo('unresolvable')).toBe('WEBHOOK_HOST_NOT_FOUND');
  });
});
